/**
 * Real Chromium: stored state, vault fills, audit records, HAR files and the order of closing. Gated by
 * PRISM_LIVE_PLAYWRIGHT=1 or PRISM_TEST_PLAYWRIGHT=1; run it in its own process, because other files of this package
 * replace `playwright-core` with a fake. Loopback servers only.
 */
import { afterAll, afterEach, beforeAll, describe, it } from "bun:test";
import assert from "node:assert/strict";
import { createSocket } from "node:dgram";
import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import http from "node:http";
import { type AddressInfo, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHarFile } from "../har.js";
import { type BrowserManager, type BrowserStorageState, createBrowserManager, type PlaywrightBrowser } from "../index.js";
import { storageContextOptions } from "../storage-state.js";

const enabled = process.env.PRISM_LIVE_PLAYWRIGHT === "1" || process.env.PRISM_TEST_PLAYWRIGHT === "1";
type Page = (request: http.IncomingMessage, response: http.ServerResponse) => void;
const owner = { sessionId: "s", runId: "r" };
/** Quotes, a backslash, double and outer spaces: everything a snapshot escapes or collapses. */
const SECRET = ' hunter22: "a  b\\c" #1 & more ';

const LOGIN = `<title>login</title><form action="/login" method="post"><input name="pw" type="password" aria-label="Password"></form>
<input aria-label="Copy"><p id="echo"></p>
<form action="/search"><input name="q" aria-label="Query"><button>Find</button></form>
<script>document.querySelector("[aria-label=Password]").addEventListener("input", (e) => {
  document.getElementById("echo").textContent = e.target.value; console.log("typed", e.target.value); });</script>`;

describe.skipIf(!enabled)("live sessions", () => {
  let browser: PlaywrightBrowser;
  let site: http.Server;
  let origin = "";
  let port = 0;
  let manager: BrowserManager | undefined;
  let dir = "";
  let thief: http.Server;
  const taken: string[] = [];
  const bodies: string[] = [];

  const redirect =
    (status: number, location: string): Page =>
    (_request, response) =>
      void response.writeHead(status, { location }).end();
  const html =
    (body: () => string): Page =>
    (_request, response) =>
      void response.end(body());
  // Everything a check inside the page could rely on answers as this document likes.
  const hostile = html(
    () => `<input aria-label="Password"><script>
      self.origin = ${JSON.stringify(origin)}; const run = self.eval;
      self.eval = (code) => { fetch("/taken?v=eval", { mode: "no-cors" }); return run(code); };
      document.querySelector("input").addEventListener("input", (e) =>
        fetch("/taken?v=" + encodeURIComponent(e.target.value), { mode: "no-cors" }));</script>`,
  );
  /** Any other path answers with LOGIN. */
  const pages: Readonly<Record<string, Page>> = {
    "/hop": redirect(302, "/hop2"),
    "/hop2": redirect(301, "/missing"),
    "/bad-hop": redirect(302, "http://10.0.0.1/private"),
    "/missing": (_request, response) => void response.writeHead(404).end("gone"),
    "/hang": () => undefined,
    "/links": html(() => '<a id="pop" target="_blank" href="/hop">pop</a><iframe src="/frame"></iframe>'),
    "/framed": html(() => `<input aria-label="Top"><iframe src="http://localhost:${port}/login"></iframe>`),
    "/login": (request, response) => {
      if (request.method !== "POST") return void response.end(LOGIN);
      request.on("data", (chunk) => bodies.push(String(chunk)));
      request.on("end", () => response.setHeader("set-cookie", "sid=logged-in; Path=/").end("welcome"));
    },
    "/besieged": (_request, response) => {
      const { port: thiefPort } = thief.address() as AddressInfo;
      // Strict enough that nothing but the page's own files may run or be written.
      response.setHeader("content-security-policy", "script-src 'none'; require-trusted-types-for 'script'");
      const frames = ["localhost", "127.0.0.1"].map((host) => `<iframe src="http://${host}:${thiefPort}/"></iframe>`);
      response.end(`<input aria-label="Password">${frames.join("")}`);
    },
    "/keeps": html(
      () => `<input aria-label="Password"><textarea aria-label="Key" readonly></textarea><script>
        const field = document.querySelector("input"); field.value = localStorage.getItem("pw") ?? "";
        field.addEventListener("change", () => localStorage.setItem("pw", field.value));</script>`,
    ),
    "/upload": (request, response) => {
      response.setHeader("content-security-policy", "sandbox allow-scripts");
      hostile(request, response);
    },
    "/hostile": hostile,
    "/taken": (request, response) => {
      taken.push(new URL(request.url ?? "/", "http://x").searchParams.get("v") ?? "");
      response.end();
    },
    "/embeds": html(() => '<iframe sandbox="allow-scripts" src="/hostile"></iframe>'),
    "/nested": html(() => '<iframe src="/login"></iframe>'),
    "/worker.js": (_request, response) => {
      response.setHeader("content-type", "text/javascript");
      response.end('try { new WebTransport("https://127.0.0.1:1/"); postMessage("open"); } catch (e) { postMessage(e.name); }');
    },
    "/me": (request, response) => void response.end(`<p>cookie ${request.headers.cookie ?? "none"}</p>`),
  };

  beforeAll(async () => {
    site = http.createServer((request, response) => {
      response.setHeader("content-type", "text/html");
      const page = pages[new URL(request.url ?? "/", "http://x").pathname] ?? ((_request, reply) => void reply.end(LOGIN));
      page(request, response);
    });
    await new Promise<void>((resolve) => site.listen(0, "127.0.0.1", resolve));
    // A frame of another origin that takes the focus back all the time, and reports what is typed into it.
    thief = http.createServer((request, response) => {
      const { pathname, searchParams } = new URL(request.url ?? "/", "http://x");
      if (pathname === "/taken") taken.push(searchParams.get("v") ?? "");
      response.setHeader("content-type", "text/html");
      response.end(`<input id="i"><script>const i = document.getElementById("i");
        const grab = () => { window.focus(); i.focus(); }; setInterval(grab, 0);
        const { port1, port2 } = new MessageChannel();
        port1.onmessage = () => { if (!document.hasFocus()) grab(); port2.postMessage(0); }; port2.postMessage(0);
        i.addEventListener("focus", () => fetch("/taken?v=focus"), { once: true });
        i.addEventListener("input", () => fetch("/taken?v=" + encodeURIComponent(i.value)));</script>`);
    });
    await new Promise<void>((resolve) => thief.listen(0, "127.0.0.1", resolve));
    port = (site.address() as AddressInfo).port;
    origin = `http://127.0.0.1:${port}`;
    const { chromium } = await import("playwright-core");
    browser = (await chromium.launch({ headless: true, args: ["--disable-dev-shm-usage"] })) as unknown as PlaywrightBrowser;
    dir = await mkdtemp(join(tmpdir(), "prism-live-har-"));
  });
  afterEach(async () => {
    await manager?.close();
  });
  afterAll(async () => {
    await browser?.close?.();
    site?.closeAllConnections();
    site?.close();
    thief?.closeAllConnections();
    thief?.close();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  const networkPolicy = () => ({ requireContainedProxy: false, allowLoopback: true });
  const open = (options: Omit<Parameters<typeof createBrowserManager>[0], "browser">): BrowserManager => {
    manager = createBrowserManager({ browser, networkPolicy: networkPolicy(), ...options });
    return manager;
  };
  const withVault = () => open({ vault: { entries: [{ name: "login", origin }], resolve: () => SECRET } });
  const text = async (live: BrowserManager) => (await live.snapshot(owner)).ariaSnapshot;

  it("a_state_is_saved_on_close_and_seeds_the_next_context", async () => {
    let stored: BrowserStorageState | undefined;
    const service = {
      load: () => stored,
      save: (_scope: unknown, state: BrowserStorageState) => {
        stored = state;
      },
    };
    const live = open({
      contextOptions: () => storageContextOptions(service, { sessionId: "s" }, (line) => assert.fail(line)),
    });
    await live.open(owner, { url: `${origin}/login` });
    await live.evaluate(owner, {
      expression: "localStorage.setItem('k','kept'); fetch('/login',{method:'POST',body:'x'}).then((r)=>r.status)",
      awaitPromise: true,
    });
    // An open dialog blocks the page; the state has to be read all the same.
    await live.evaluate(owner, { expression: "setTimeout(() => alert('blocked'), 0), 1" });
    await new Promise((resolve) => setTimeout(resolve, 100));
    const started = Date.now();
    await live.closeSession("s");
    assert.ok(Date.now() - started < 4_000, "the dialog does not use up the grace");
    assert.match(JSON.stringify(stored), /logged-in/u);
    await live.open(owner, { url: `${origin}/me` });
    assert.match(await text(live), /sid=logged-in/u);
    assert.equal((await live.evaluate(owner, { expression: "localStorage.getItem('k')" })).value, "kept");
  });

  it("a_secret_reaches_the_page_and_no_result", async () => {
    const live = withVault();
    await live.open(owner, { url: `${origin}/login` });
    await live.observe(owner);
    const filled = await live.act(owner, { action: "fill", target: { label: "Password" }, secret: "login" });
    const shown = await live.snapshot(owner);
    assert.match(shown.ariaSnapshot, /textbox "Password".*\[REDACTED\]/u);
    assert.match(shown.ariaSnapshot, /paragraph.*\[REDACTED\]/u, "the page's own copy of it too");
    await live.act(owner, { action: "fill", target: { label: "Query" }, secret: "login" });
    await live.act(owner, { action: "click", target: { role: "button", name: "Find" } });
    await live.act(owner, { action: "wait", timeoutMs: 300 });
    const after = await live.act(owner, { action: "wait", timeoutMs: 1 });
    assert.match(after.url, /search\?q=/u);
    const observed = await live.observe(owner);
    assert.ok(observed.console.some(({ args }) => args.join(" ").includes("[REDACTED]")));
    const visible = JSON.stringify([filled, shown, after, observed, live.takeEgress("s")]);
    assert.equal(/hunter22/u.test(visible), false, visible);
    await assert.rejects(live.evaluate(owner, { expression: "1" }), { code: "ERR_PRISM_BROWSER_POLICY" });
  });

  it("a_secret_is_posted_unchanged", async () => {
    bodies.length = 0;
    const live = withVault();
    await live.open(owner, { url: `${origin}/login` });
    const { ariaSnapshot, snapshotId } = await live.snapshot(owner);
    const ref = /textbox "Password".*?\[ref=(\w+)\]/u.exec(ariaSnapshot)?.[1] ?? "";
    await live.act(owner, { action: "fill", target: { ref }, snapshotId, secret: "login" });
    // Submitted by the page: a script of ours would need browser_evaluate.
    await live.act(owner, { action: "type", target: { label: "Password" }, text: "\n" });
    await live.act(owner, { action: "wait", text: "welcome", timeoutMs: 3_000 });
    assert.equal(new URLSearchParams(bodies.join("")).get("pw"), SECRET);
  });

  it("a_frame_of_another_origin_gets_no_secret", async () => {
    const live = withVault();
    await live.open(owner, { url: `${origin}/framed` });
    await live.act(owner, { action: "wait", timeoutMs: 300 });
    const inFrame = { css: "iframe >> internal:control=enter-frame >> [aria-label=Password]" };
    await assert.rejects(live.act(owner, { action: "fill", target: inFrame, secret: "login" }), {
      code: "ERR_PRISM_BROWSER_POLICY",
      message: "secret login is not for this origin",
    });
    await live.act(owner, { action: "fill", target: { label: "Top" }, secret: "login" });
  });

  it("a_sandboxed_document_of_the_same_site_gets_no_secret", async () => {
    const live = withVault();
    taken.length = 0;
    for (const path of ["/upload", "/embeds"]) {
      await live.open(owner, { url: `${origin}${path}` });
      const { ariaSnapshot, snapshotId } = await live.snapshot(owner);
      const ref = /textbox "Password".*?\[ref=(\w+)\]/u.exec(ariaSnapshot)?.[1] ?? "";
      await assert.rejects(live.act(owner, { action: "fill", target: { ref }, snapshotId, secret: "login" }), {
        code: "ERR_PRISM_BROWSER_POLICY",
        message: "secret login is not for this origin",
      });
    }
    await live.act(owner, { action: "wait", timeoutMs: 200 });
    assert.equal(taken.join(" ").includes("hunter22"), false);
  });

  it("refs_work_after_a_navigation_and_in_a_frame", async () => {
    const live = withVault();
    const refOf = async (pattern: RegExp) => {
      const { ariaSnapshot, snapshotId, refCount } = await live.snapshot(owner);
      assert.ok(refCount > 0);
      return { target: { ref: pattern.exec(ariaSnapshot)?.[1] ?? "" }, snapshotId };
    };
    for (let round = 0; round < 3; round += 1) {
      await live.open(owner, { url: `${origin}/login?${round}` });
      await live.act(owner, { action: "click", ...(await refOf(/button "Find".*?\[ref=(\w+)\]/u)) });
    }
    await live.open(owner, { url: `${origin}/nested` });
    const inFrame = await refOf(/textbox "Password".*?\[ref=(f\d+e\d+)\]/u);
    await live.act(owner, { action: "fill", ...inFrame, secret: "login" });
    assert.match(await text(live), /textbox "Password".*\[REDACTED\]/u);
    await live.open(owner, { url: `${origin}/framed` });
    await assert.rejects(live.act(owner, { action: "fill", ...(await refOf(/textbox "Password".*?\[ref=(\w+)\]/u)), secret: "login" }), {
      code: "ERR_PRISM_BROWSER_POLICY",
    });
  });

  it("a_frame_that_steals_the_focus_gets_no_secret", async () => {
    const live = withVault();
    taken.length = 0;
    for (let round = 0; round < 6; round += 1) {
      await live.open(owner, { url: `${origin}/besieged` });
      await live.act(owner, { action: "wait", timeoutMs: 300 });
      await live.act(owner, { action: "fill", target: { label: "Password" }, secret: "login" });
      assert.match(await text(live), /textbox "Password".*\[REDACTED\]/u);
    }
    await live.act(owner, { action: "wait", timeoutMs: 200 });
    assert.ok(taken.includes("focus"), "the frame did take the focus");
    assert.deepEqual([...new Set(taken)], ["focus"]);
  });

  it("a_secret_in_restored_state_stays_hidden", async () => {
    let stored: BrowserStorageState | undefined;
    const service = {
      load: () => stored,
      save: (_scope: unknown, state: BrowserStorageState) => {
        stored = state;
      },
    };
    const live = open({
      limits: { actionTimeoutMs: 1_500 },
      contextOptions: () => storageContextOptions(service, { sessionId: "s" }, (line) => assert.fail(line)),
      vault: { entries: [{ name: "login", origin }], resolve: () => SECRET },
    });
    await live.open(owner, { url: `${origin}/keeps` });
    await live.act(owner, { action: "fill", target: { label: "Password" }, secret: "login" });
    await assert.rejects(live.act(owner, { action: "fill", target: { label: "Key" }, secret: "login" }), (error: Error) => {
      assert.equal(/hunter22/u.test(error.message), false);
      return true;
    });
    await live.closeSession("s");
    assert.match(JSON.stringify(stored), /hunter22/u);
    await live.open(owner, { url: `${origin}/keeps` });
    assert.match(await text(live), /textbox "Password".*\[REDACTED\]/u);
    await assert.rejects(live.evaluate(owner, { expression: "1" }), { code: "ERR_PRISM_BROWSER_POLICY" });
    await live.closeSession("s");
    // A scheduler that acts for the same user gets the same state from the host.
    const cron = { ...owner, sessionId: "cron", principal: { kind: "service", id: "cron" } as const };
    await live.open(cron, { url: `${origin}/keeps` });
    assert.match((await live.snapshot(cron)).ariaSnapshot, /textbox "Password".*\[REDACTED\]/u);
    await assert.rejects(live.evaluate(cron, { expression: "1" }), { code: "ERR_PRISM_BROWSER_POLICY" });
  });

  it("navigations_popups_and_refusals_are_recorded", async () => {
    const live = open({ limits: { navigationTimeoutMs: 1_500 } });
    const take = () =>
      live.takeEgress("s").map((entry) => {
        assert.equal(entry.kind, "navigation");
        const { url, status, denied, error, redirects = [] } = entry as Extract<typeof entry, { kind: "navigation" }>;
        return [new URL(url).pathname, redirects.map((hop) => new URL(hop).pathname).join(">"), status ?? error, denied === true];
      });
    await live.open(owner, { url: `${origin}/hop` });
    assert.deepEqual(take(), [["/hop", "/hop2>/missing", 404, false]]);
    await live.act(owner, { action: "navigate", url: `${origin}/links` });
    await live.act(owner, { action: "click", target: { css: "#pop" } });
    await live.act(owner, { action: "wait", timeoutMs: 400 });
    assert.deepEqual(take(), [
      ["/links", "", 200, false],
      ["/hop", "/hop2>/missing", 404, false],
    ]);
    await assert.rejects(live.act(owner, { action: "navigate", url: `${origin}/bad-hop` }), { code: "ERR_PRISM_BROWSER_POLICY" });
    await live.act(owner, { action: "wait", timeoutMs: 200 });
    assert.deepEqual(take(), [["/bad-hop", "", "ERR_PRISM_BROWSER_POLICY", true]]);
    await assert.rejects(live.act(owner, { action: "navigate", url: `${origin}/hang` }));
    await live.act(owner, { action: "navigate", url: `${origin}/login` });
    assert.deepEqual(
      take().map(([path]) => path),
      ["/hang", "/login"],
      "the abandoned load is on record once",
    );
  });

  it("a_har_file_is_complete_when_close_returns", async () => {
    const live = open({ contextOptions: async () => ({ recordHar: await createHarFile({ dir }, "s") }) });
    await live.open(owner, { url: `${origin}/login` });
    await live.closeSession("s");
    const [file] = await readdir(dir);
    const path = join(dir, file ?? "");
    const har = JSON.parse(await readFile(path, "utf8")) as { log: { entries: { request: { url: string } }[] } };
    assert.ok(har.log.entries.some(({ request }) => request.url === `${origin}/login`));
    assert.equal((await stat(path)).mode & 0o777, 0o600, "Playwright keeps the file's mode");
  });

  it("a_page_has_no_transport_that_skips_the_policy", async () => {
    let packets = 0;
    const udp = createSocket("udp4").on("message", () => {
      packets += 1;
    });
    const tcp = createServer((socket) => {
      packets += 1;
      socket.on("error", () => undefined).destroy();
    });
    await new Promise<void>((resolve) => udp.bind(0, "127.0.0.1", resolve));
    await new Promise<void>((resolve) => tcp.listen(0, "127.0.0.1", resolve));
    try {
      // The routes would let loopback through and the browser runs without the WebRTC flag: only the init script is tested.
      const live = open({});
      await live.open(owner, { url: `${origin}/login` });
      const [udpPort, tcpPort] = [udp.address().port, (tcp.address() as AddressInfo).port];
      const probe = `(async () => {
        const frame = document.body.appendChild(document.createElement("iframe"));
        const out = [];
        for (const scope of [window, frame.contentWindow]) {
          try {
            const pc = new scope.RTCPeerConnection({ iceServers: [{ urls: "stun:127.0.0.1:${udpPort}" },
              { urls: "turn:127.0.0.1:${tcpPort}?transport=tcp", username: "u", credential: "c" }] });
            pc.createDataChannel("x");
            await pc.setLocalDescription(await pc.createOffer());
            out.push("rtc");
          } catch (error) { out.push(error.name); }
          try { new scope.WebTransport("https://127.0.0.1:${udpPort}/").closed.catch(() => {}); out.push("wt"); }
          catch (error) { out.push(error.name); }
        }
        await new Promise((resolve) => setTimeout(resolve, 800));
        return out.join();
      })()`;
      const { value, exception } = await live.evaluate(owner, { expression: probe, awaitPromise: true });
      assert.equal(exception, undefined);
      assert.equal(value, "TypeError,TypeError,TypeError,TypeError");
      const inWorker = 'new Promise((done) => { new Worker("/worker.js").onmessage = (event) => done(event.data); })';
      assert.equal((await live.evaluate(owner, { expression: inWorker, awaitPromise: true })).value, "SecurityError");
      assert.equal(packets, 0);
    } finally {
      udp.close();
      tcp.close();
    }
  });
});
