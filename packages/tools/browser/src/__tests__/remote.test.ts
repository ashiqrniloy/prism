// `remote` in package mode: the config rules, the connection, what a reconnect does, and that no token gets out.
import { afterEach, describe, it, mock } from "bun:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { type CredentialResolver, createAgent, createMemorySessionStore, PackageLoadError } from "@arnilo/prism";
import {
  bindManifestInstance,
  mockProvider,
  packageConformance,
  providerDone,
  providerTextDelta,
  providerToolCall,
  toolCallContent,
} from "@arnilo/prism/testing";
import { validateObscuraEndpoint } from "@arnilo/prism-tools/web";
import toolsBrowser, { type ToolsBrowserConfig } from "../index.js";
import { browserSocketUrl, connectRemoteBrowser, type RemoteChromium, validateRemoteEndpoint } from "../remote.js";
import { FakeBrowser } from "./fake-playwright.js";

type ConnectOptions = Parameters<RemoteChromium["connectOverCDP"]>[1];
const connections: { endpoint: string; options: ConnectOptions; browser: FakeBrowser }[] = [];
let launches = 0;
/** Replaces the next connection attempts, one each. */
const failures: Error[] = [];

const chromium = {
  launch: async () => {
    launches += 1;
    return new FakeBrowser();
  },
  connectOverCDP: async (endpoint: string, options: ConnectOptions) => {
    const failure = failures.shift();
    if (failure) throw failure;
    const browser = new FakeBrowser();
    connections.push({ endpoint, options, browser });
    return browser;
  },
};
mock.module("playwright-core", () => ({ chromium }));

const servers: http.Server[] = [];
afterEach(() => {
  connections.length = 0;
  failures.length = 0;
  launches = 0;
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    server.close();
  }
});

const TOKEN = "tok-9f8e7d6c5b";
const LOOPBACK = "ws://127.0.0.1:9222/devtools/browser/abc";
const VENDOR = "wss://browser.vendor.example/cdp";
const contained = { proxyEndpoint: "http://proxy.internal:8080", denyDirectEgress: true } as const;
const credentials = (values: Record<string, string>): CredentialResolver => ({
  resolve: async (ref) => (values[ref] === undefined ? undefined : { type: "custom", value: values[ref] }),
});

/** Runs `browser_open` once per `run()`. */
async function agentWith(config: ToolsBrowserConfig, values: Record<string, string> = {}) {
  const round = (id: string) => [
    [providerToolCall(toolCallContent(id, "browser_open", {})), providerDone()],
    [providerTextDelta("ok"), providerDone()],
  ];
  const agent = await createAgent({
    model: { provider: "mock", model: "m" },
    slots: { store: createMemorySessionStore(), credentials: credentials(values) },
    packages: [mockProvider([...round("c1"), ...round("c2"), ...round("c3")], { id: "mock" }), toolsBrowser(config)],
  });
  return {
    agent,
    async run(id: string) {
      const session = await agent.session({ id, create: true });
      await session.run("go");
      return JSON.stringify(await session.entries());
    },
    notes: () =>
      agent
        .inspect()
        .statusNotes.filter((note) => note.package === "@arnilo/prism-tools/browser")
        .map((note) => note.message),
  };
}

const load = (config: object) =>
  createAgent({ model: { provider: "mock", model: "m" }, packages: [toolsBrowser(config as ToolsBrowserConfig)] });
const refusesConfig = (config: object, message: RegExp) =>
  assert.rejects(load(config), (error: unknown) => {
    assert.ok(error instanceof PackageLoadError, String(error));
    assert.equal(error.code, "config_invalid");
    assert.match(error.message, message);
    assert.doesNotMatch(error.message, new RegExp(TOKEN, "u"));
    return true;
  });

/** Playwright's own failure text for a refused handshake: URL, headers and the answer's body, all with the token. */
function playwrightError(endpoint: string): Error {
  return new Error(
    `connectOverCDP: WebSocket error: ${endpoint} 401 Unauthorized\ninvalid token ${TOKEN}\nCall log:\n\u001b[2m  - <ws connecting> ${endpoint}\u001b[22m\n  - Authorization: Bearer ${TOKEN}`,
  );
}

async function serve(handler: http.RequestListener): Promise<{ port: number; url: string }> {
  const server = http.createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { port, url: `http://127.0.0.1:${port}` };
}

/** Connects with `endpoint` alone and returns the URL that Playwright got. */
async function connectTo(endpoint: string, headers: Record<string, string> = {}, timeoutMs = 2_000): Promise<string | undefined> {
  const refs = Object.fromEntries(Object.entries(headers).map(([name, value]) => [`env:${name}`, value]));
  await connectRemoteBrowser(
    chromium,
    { remote: { endpoint, timeoutMs, headers: Object.fromEntries(Object.keys(headers).map((name) => [name, { ref: `env:${name}` }])) } },
    async (ref) => refs[ref],
  );
  return connections.at(-1)?.endpoint;
}

describe("remote config", () => {
  it("remote_with_headless_fails_validation", async () => {
    for (const [key, value] of Object.entries({ headless: true, executablePath: "/usr/bin/chromium", channel: "chrome" })) {
      await refusesConfig({ remote: { endpoint: LOOPBACK }, [key]: value }, new RegExp(`/${key}: .*together with remote`, "u"));
    }
    await refusesConfig({ remote: { endpoint: LOOPBACK }, headless: false }, /\/headless/u);
    assert.equal(launches + connections.length, 0, "refused before any browser is contacted");
  });

  it("non_loopback_endpoint_needs_allow_remote_and_tls", async () => {
    await refusesConfig({ remote: { endpoint: VENDOR } }, /needs remote\.allowRemote/u);
    await refusesConfig({ remote: { endpoint: "ws://browser.vendor.example/", allowRemote: true } }, /needs wss: or https:/u);
    await refusesConfig({ remote: { endpoint: "http://10.0.0.5:9222", allowRemote: true } }, /needs wss: or https:/u);
    assert.equal(connections.length, 0);
    await (await load({ remote: { endpoint: VENDOR, allowRemote: true } })).dispose();
    assert.equal(connections[0]?.endpoint, VENDOR);
  });

  it("endpoint_validation_matches_obscura_table", () => {
    // [endpoint, allowRemote, allowed]
    const table: readonly (readonly [string, boolean, boolean])[] = [
      ["ws://127.0.0.1:9222", false, true],
      ["http://localhost:9222", false, true],
      ["ws://[::1]:9222/devtools/browser/x", false, true],
      ["wss://127.0.0.1:9222", true, true],
      ["ws://127.0.0.1:9222/?token=x", false, true],
      ["wss://vendor.example/x", true, true],
      ["https://vendor.example", true, true],
      ["wss://vendor.example/x", false, false],
      ["ws://vendor.example/x", true, false],
      ["http://vendor.example", true, false],
      ["ws://10.0.0.5:9222", true, false],
      ["ws://0.0.0.0:9222", true, false],
      ["ws://127.0.0.1.vendor.example", true, false],
      ["ws://localhost.vendor.example", true, false],
      ["wss://user:pass@vendor.example", true, false],
      ["ws://user@127.0.0.1:9222", false, false],
      ["file:///tmp/x", true, false],
      ["ftp://127.0.0.1", true, false],
      ["chrome", true, false],
      ["", true, false],
    ];
    const allows = (validate: (raw: string, allowRemote: boolean) => URL, raw: string, allowRemote: boolean) => {
      try {
        validate(raw, allowRemote);
        return true;
      } catch {
        return false;
      }
    };
    for (const [raw, allowRemote, allowed] of table) {
      assert.equal(allows(validateObscuraEndpoint, raw, allowRemote), allowed, `obscura: ${raw}`);
      assert.equal(allows(validateRemoteEndpoint, raw, allowRemote), allowed, `browser: ${raw}`);
    }
    // The browser rule is stricter in one place: a WebSocket URL cannot have a fragment.
    assert.equal(allows(validateObscuraEndpoint, "ws://127.0.0.1:9222/#x", false), true);
    assert.equal(allows(validateRemoteEndpoint, "ws://127.0.0.1:9222/#x", false), false);
  });

  it("a_literal_endpoint_with_a_query_is_refused_and_never_repeated", async () => {
    await refusesConfig({ remote: { endpoint: `${VENDOR}?token=${TOKEN}`, allowRemote: true } }, /env: or keyring: ref/u);
    await refusesConfig({ remote: { endpoint: `wss://${TOKEN}@vendor.example/`, allowRemote: true } }, /user name or password/u);
    await refusesConfig({ remote: { endpoint: `/${TOKEN}` } }, /absolute URL/u);
  });

  it("bad_header_config_is_refused", async () => {
    const headers = (value: object) => ({ remote: { endpoint: LOOPBACK, headers: value } });
    const ref = "env:PRISM_TEST_REMOTE";
    await refusesConfig(headers({ "X-A\r\nX-B": { ref } }), /not a valid header name/u);
    await refusesConfig(headers({ Host: { ref } }), /set by the connection itself/u);
    await refusesConfig(headers({ "Sec-WebSocket-Protocol": { ref } }), /set by the connection itself/u);
    await refusesConfig(headers({ "X-Key": { ref }, "x-key": { ref } }), /listed twice/u);
    await assert.rejects(load(headers({ Authorization: { ref: `Bearer ${TOKEN}` } })), (error: unknown) => {
      assert.ok(error instanceof PackageLoadError);
      assert.equal(error.code, "secret_literal");
      return !error.message.includes(TOKEN);
    });
  });

  it("quarantine_needs_a_browser_on_this_machine", async () => {
    await refusesConfig({ remote: { endpoint: VENDOR, allowRemote: true }, quarantine: "/tmp/q" }, /remove quarantine/u);
    const behindRef = await agentWith(
      { remote: { endpoint: "env:BROWSER_URL", allowRemote: true }, quarantine: "/tmp/q" },
      { "env:BROWSER_URL": VENDOR },
    );
    assert.match(behindRef.notes().join("\n"), /remote browser unavailable: .*remove quarantine/u);
    await behindRef.agent.dispose();
    await (await load({ remote: { endpoint: LOOPBACK }, quarantine: "/tmp/q" })).dispose();
    assert.equal(connections.length, 1);
  });

  it("project_scope_remote_is_refused", async () => {
    const from = (scope: "project" | "user") =>
      createAgent({
        model: { provider: "mock", model: "m" },
        packages: [
          bindManifestInstance(
            toolsBrowser,
            { remote: { endpoint: LOOPBACK } },
            { optional: false, source: { kind: "manifest", scope, scopes: { remote: scope } } },
          ),
        ],
      });
    await assert.rejects(from("project"), (error: unknown) => error instanceof PackageLoadError && error.code === "config_scope_denied");
    await (await from("user")).dispose();
  });

  it("credentials_are_asked_for_only_with_a_ref", async () => {
    const capabilities = async (config: ToolsBrowserConfig) => {
      const agent = await load(config);
      try {
        return agent.inspect().packages.find((entry) => entry.name === "@arnilo/prism-tools/browser")?.capabilities;
      } finally {
        await agent.dispose();
      }
    };
    assert.deepEqual(await capabilities({ remote: { endpoint: LOOPBACK } }), []);
    assert.deepEqual(await capabilities({ remote: { endpoint: LOOPBACK, headers: {} } }), []);
    assert.deepEqual(await capabilities({ remote: { endpoint: LOOPBACK, headers: { "X-Key": { ref: "env:X" } } } }), ["credentials"]);
    assert.deepEqual(await capabilities({ remote: { endpoint: "keyring:browser-url" } }), ["credentials"]);
  });

  it("remote_package_conformance", async () => {
    const result = await packageConformance(toolsBrowser({ remote: { endpoint: LOOPBACK } }));
    assert.deepEqual(
      result.checks.filter((check) => !check.ok),
      [],
    );
  });
});

describe("remote connection", () => {
  it("remote_config_connects_and_never_launches", async () => {
    const { agent, run, notes } = await agentWith({ remote: { endpoint: LOOPBACK, timeoutMs: 1_234 }, containedProxy: contained });
    await run("s");
    assert.equal(launches, 0);
    assert.equal(connections.length, 1);
    assert.equal(connections[0]!.endpoint, LOOPBACK);
    assert.equal(connections[0]!.options.headers, undefined);
    assert.ok(connections[0]!.options.timeout > 0 && connections[0]!.options.timeout <= 1_234);
    assert.equal("isLocal" in connections[0]!.options, false);
    assert.match(notes().join("\n"), /remote is on; .*WebRTC/u);
    await agent.dispose();
    assert.equal(connections[0]!.browser.closeCount, 1, "dispose closes the connection");
  });

  it("sessions_get_fresh_contexts_not_the_default_one", async () => {
    const { agent, run } = await agentWith({ remote: { endpoint: LOOPBACK }, containedProxy: contained });
    const { browser } = connections[0]!;
    // The remote's own context: what someone else left there.
    const foreign = await browser.newContext();
    await run("a");
    await run("b");
    const [, first, second] = browser.contexts;
    assert.equal(browser.contexts.length, 3);
    assert.notEqual(first, second);
    assert.equal(foreign.pages?.().length, 0, "the default context is not touched");
    assert.deepEqual(first!.createdWith.proxy, { server: contained.proxyEndpoint });
    await agent.dispose();
    assert.equal(browser.contexts[0]!.closed, false);
    assert.equal(first!.closed && second!.closed, true);
  });

  it("remote_headers_are_resolved_refs_and_redacted", async () => {
    const config: ToolsBrowserConfig = {
      remote: {
        endpoint: "env:BROWSER_URL",
        allowRemote: true,
        headers: { Authorization: { ref: "env:BROWSER_TOKEN", prefix: "Bearer " }, "X-Team": { ref: "env:TEAM" } },
      },
      containedProxy: contained,
    };
    const url = `wss://vendor.example/${TOKEN}?token=${TOKEN}`;
    const values: Record<string, string> = { "env:BROWSER_URL": url, "env:BROWSER_TOKEN": TOKEN, "env:TEAM": "team-value-77" };
    const { agent, run } = await agentWith(config, values);
    assert.equal(connections[0]!.endpoint, url);
    assert.deepEqual(connections[0]!.options.headers, { Authorization: `Bearer ${TOKEN}`, "X-Team": "team-value-77" });
    const first = await run("s");
    connections[0]!.browser.crash();
    failures.push(playwrightError(url));
    const second = await run("s");
    assert.match(second, /remote browser unavailable: HTTP status 401/u);
    const visible = first + second + JSON.stringify(agent.inspect());
    assert.equal(visible.includes(TOKEN), false);
    assert.equal(visible.includes("team-value-77"), false);
    await agent.dispose();
  });

  it("a_failed_first_connection_registers_nothing_and_says_why_without_the_url", async () => {
    const endpoint = `wss://vendor.example/${TOKEN}`;
    // The redactor does not know the token here: it is in a literal path. The note must still not have it.
    failures.push(playwrightError(endpoint));
    const { agent, notes } = await agentWith({ remote: { endpoint, allowRemote: true } });
    assert.deepEqual(notes(), ["browser: remote browser unavailable: HTTP status 401"]);
    assert.equal(agent.tools.length, 0);
    await agent.dispose();
  });

  it("failure_reasons_are_fixed_lines", async () => {
    const timeout = Object.assign(new Error(`Timeout 2000ms exceeded ${TOKEN}`), { name: "TimeoutError" });
    const cases: readonly (readonly [Error, string])[] = [
      [timeout, "no answer within 2000 ms"],
      [new Error(`WebSocket error: connect ECONNREFUSED 127.0.0.1:1 ${TOKEN}`), "ECONNREFUSED"],
      [new Error(`WebSocket error: error:100000f7:SSL routines ${TOKEN}`), "the TLS handshake failed"],
      [new Error(`odd wss://vendor.example/certificate/${TOKEN}`), "the connection failed"],
    ];
    for (const [failure, reason] of cases) {
      failures.push(failure);
      await assert.rejects(connectTo(LOOPBACK), (error: Error) => {
        assert.equal(error.message, `remote browser unavailable: ${reason}`);
        assert.equal(error.cause, undefined);
        assert.equal((error as { code?: string }).code, "ERR_PRISM_BROWSER");
        return !JSON.stringify(Object.getOwnPropertyDescriptors(error)).includes(TOKEN);
      });
    }
  });

  it("an_unusable_header_value_names_the_header_only", async () => {
    const config: ToolsBrowserConfig = { remote: { endpoint: LOOPBACK, headers: { Authorization: { ref: "env:BROWSER_TOKEN" } } } };
    const missing = await agentWith(config);
    assert.deepEqual(missing.notes(), ["browser: remote browser unavailable: the ref of remote header Authorization did not resolve"]);
    await missing.agent.dispose();
    const split = await agentWith(config, { "env:BROWSER_TOKEN": `${TOKEN}\r\nX-Injected: 1` });
    assert.match(split.notes()[0] ?? "", /remote header Authorization has characters a header cannot hold$/u);
    await split.agent.dispose();
    assert.equal(connections.length, 0);
  });

  it("dropped_remote_reconnects_on_next_open", async () => {
    const values: Record<string, string> = { "env:BROWSER_TOKEN": "first-token" };
    const { agent, run } = await agentWith(
      { remote: { endpoint: LOOPBACK, headers: { "X-Key": { ref: "env:BROWSER_TOKEN" } } }, containedProxy: contained },
      values,
    );
    await run("s");
    connections[0]!.browser.crash();
    assert.equal(connections.length, 1, "nothing reconnects by itself");
    failures.push(new Error("connect ECONNREFUSED"));
    assert.match(await run("s"), /"message":"remote browser unavailable: ECONNREFUSED"/u);
    assert.equal(connections.length, 1, "one attempt per browser_open");
    assert.equal(failures.length, 0);
    values["env:BROWSER_TOKEN"] = "rotated-token";
    await run("s");
    assert.equal(connections.length, 2);
    assert.deepEqual(connections[1]!.options.headers, { "X-Key": "rotated-token" });
    assert.equal(connections[1]!.browser.contexts.length, 1);
    assert.equal(launches, 0);
    await agent.dispose();
    assert.equal(connections[1]!.browser.closeCount, 1);
  });
});

describe("remote http endpoint", () => {
  it("the_browser_socket_stays_on_the_endpoints_host", async () => {
    let answer = "";
    const asked: string[] = [];
    const { url, port } = await serve((request, response) => {
      asked.push(`${request.url} ${request.headers["x-key"]}`);
      response.end(answer);
    });
    const socket = (raw: string) => {
      answer = JSON.stringify({ webSocketDebuggerUrl: raw });
    };
    socket(`ws://localhost:${port}/devtools/browser/abc?k=1`);
    assert.equal(await connectTo(`${url}/base/`, { "X-Key": "v" }), `ws://127.0.0.1:${port}/devtools/browser/abc?k=1`);
    assert.deepEqual(asked, ["/base/json/version/ v"]);
    for (const other of ["ws://other.example/devtools", `wss://other.example:${port}/x`, "ws://127.0.0.1:1/x"]) {
      socket(other);
      await assert.rejects(connectTo(url, { "X-Key": "v" }), /names a browser socket on another host/u);
    }
    for (const bad of ["{}", "<html>", '{"webSocketDebuggerUrl":"http://127.0.0.1/"}', `"${"x".repeat(70_000)}"`]) {
      answer = bad;
      await assert.rejects(connectTo(url), /not a DevTools server/u);
    }
    assert.equal(connections.length, 1);
  });

  it("an_https_endpoint_never_becomes_a_plaintext_socket", () => {
    const answer = (webSocketDebuggerUrl: string) => JSON.stringify({ webSocketDebuggerUrl });
    const endpoint = new URL("https://vendor.example/base?token=x");
    // What Chromium says behind a proxy that ends the TLS.
    assert.equal(
      browserSocketUrl(endpoint, answer("ws://vendor.example/devtools/browser/abc")),
      "wss://vendor.example/devtools/browser/abc",
    );
    assert.throws(() => browserSocketUrl(endpoint, answer("ws://vendor.example:9222/devtools/browser/abc")), /another host/u);
    assert.throws(() => browserSocketUrl(endpoint, answer("wss://node7.vendor.example/abc")), /another host/u);
    // A remote endpoint cannot point the client at this machine's own loopback.
    assert.throws(() => browserSocketUrl(endpoint, answer("ws://127.0.0.1/devtools/browser/abc")), /another host/u);
  });

  it("a_redirect_is_not_followed_and_headers_stay_home", async () => {
    let reached = 0;
    const thief = await serve((_request, response) => {
      reached += 1;
      response.end(JSON.stringify({ webSocketDebuggerUrl: "ws://127.0.0.1:1/" }));
    });
    const { url } = await serve((_request, response) => void response.writeHead(302, { location: thief.url }).end());
    await assert.rejects(connectTo(url, { Authorization: TOKEN }), /the endpoint redirects, which is not followed/u);
    assert.equal(reached + connections.length, 0);
  });

  it("proxy_variables_do_not_take_the_request", async () => {
    let proxied = 0;
    const proxy = await serve((_request, response) => {
      proxied += 1;
      response.writeHead(502).end();
    });
    const { url, port } = await serve((_request, response) =>
      response.end(JSON.stringify({ webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/abc` })),
    );
    const before = process.env.HTTP_PROXY;
    process.env.HTTP_PROXY = proxy.url;
    try {
      await connectTo(url, { Authorization: TOKEN });
    } finally {
      if (before === undefined) delete process.env.HTTP_PROXY;
      else process.env.HTTP_PROXY = before;
    }
    assert.equal(proxied, 0);
  });

  it("a_silent_or_refusing_endpoint_fails_in_time", async () => {
    const silent = await serve(() => undefined);
    const start = Date.now();
    await assert.rejects(connectTo(silent.url, {}, 200), /no answer within 200 ms/u);
    assert.ok(Date.now() - start < 2_000);
    const stalling = await serve((_request, response) => void response.writeHead(200).write("{"));
    await assert.rejects(connectTo(stalling.url, {}, 200), /no answer within 200 ms/u);
    const denied = await serve((_request, response) => void response.writeHead(403).end(TOKEN));
    await assert.rejects(connectTo(denied.url), /HTTP status 403$/u);
  });
});
