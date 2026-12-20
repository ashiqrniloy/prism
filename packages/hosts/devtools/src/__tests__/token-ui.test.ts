import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { type Agent, createAgent, providerDone, providerTextDelta } from "@arnilo/prism";
import { mockProvider } from "@arnilo/prism/testing";
import { serveDevtools } from "../index.js";
import { DEVTOOLS_SESSION_COOKIE, DevtoolsLogin, LOGIN_CODE_TTL_MS } from "../login.js";

const TOKEN_ENV = "PRISM_DEVTOOLS_TOKEN_UI_TEST";
const TOKEN = "devtools-token-ui-secret";

/** Asserts a value is present and narrows it. */
function present<T>(value: T | null | undefined, what: string): T {
  assert.ok(value !== null && value !== undefined, `${what} is missing`);
  return value;
}

async function withTokenServer(run: (devtools: ReturnType<typeof serveDevtools>, agent: Agent) => Promise<void>): Promise<void> {
  const agent = await createAgent({
    model: { provider: "mock", model: "offline" },
    packages: [mockProvider([[providerTextDelta("ok"), providerDone()]])],
  });
  process.env[TOKEN_ENV] = TOKEN;
  const devtools = serveDevtools(agent, { port: 0, token: `env:${TOKEN_ENV}`, keepAliveMs: 0 });
  try {
    await run(devtools, agent);
  } finally {
    delete process.env[TOKEN_ENV];
    await devtools.close();
    await agent.dispose();
  }
}

/** Follows the login URL by hand and returns the `Cookie` header value it set. */
async function logIn(devtools: ReturnType<typeof serveDevtools>): Promise<string> {
  const response = await fetch(present(devtools.loginUrl(), "login URL"), { redirect: "manual" });
  assert.equal(response.status, 303);
  const setCookie = present(response.headers.get("set-cookie"), "set-cookie");
  return present(setCookie.split(";")[0], "cookie pair");
}

describe("devtools token mode login", () => {
  it("one_time_code_sets_a_cookie_and_is_single_use", async () => {
    await withTokenServer(async (devtools) => {
      const login = present(devtools.loginUrl(), "login URL");
      assert.ok(login.startsWith(`${devtools.url}/?code=`));
      assert.ok(!login.includes(TOKEN), "the token never appears in a URL");

      const response = await fetch(login, { redirect: "manual" });
      assert.equal(response.status, 303);
      assert.equal(response.headers.get("location"), "/", "the redirect drops the code from the address bar");
      const setCookie = response.headers.get("set-cookie") ?? "";
      assert.match(setCookie, new RegExp(`^${DEVTOOLS_SESSION_COOKIE}=[A-Za-z0-9_-]{43};`));
      assert.match(setCookie, /HttpOnly/);
      assert.match(setCookie, /SameSite=Strict/);
      assert.match(setCookie, /Path=\//);
      assert.ok(!setCookie.includes(TOKEN));

      assert.equal((await fetch(login, { redirect: "manual" })).status, 401, "a code is spent by its first use");
      assert.equal((await fetch(`${devtools.url}/?code=made-up`, { redirect: "manual" })).status, 401);
    });
  });

  it("the Origin gate still applies to the code exchange, and a refused exchange does not spend the code", async () => {
    await withTokenServer(async (devtools) => {
      const login = present(devtools.loginUrl(), "login URL");
      const refused = await fetch(login, { redirect: "manual", headers: { origin: "https://evil.example" } });
      assert.equal(refused.status, 403);
      assert.equal((await fetch(login, { redirect: "manual" })).status, 303);
    });
  });

  it("a code expires after 60 s", () => {
    let now = 1_000;
    const login = new DevtoolsLogin(() => now);
    const stale = login.mintCode();
    now += LOGIN_CODE_TTL_MS;
    assert.equal(login.exchange(stale), undefined, "a code is dead at 60 s");
    const fresh = login.mintCode();
    now += LOGIN_CODE_TTL_MS - 1;
    const session = present(login.exchange(fresh), "session id");
    assert.ok(session, "a code is good just before 60 s");
    assert.ok(login.accepts(`other=1; ${DEVTOOLS_SESSION_COOKIE}=${session}`));
    assert.ok(!login.accepts(`${DEVTOOLS_SESSION_COOKIE}=not-a-session`));
    assert.ok(!login.accepts(null));
  });

  it("api_accepts_the_session_cookie_in_token_mode", async () => {
    await withTokenServer(async (devtools) => {
      assert.equal((await fetch(`${devtools.url}/api/inspect`)).status, 401, "no cookie, no bearer: refused");
      assert.equal((await fetch(`${devtools.url}/api/inspect`, { headers: { cookie: `${DEVTOOLS_SESSION_COOKIE}=forged` } })).status, 401);
      const cookie = await logIn(devtools);
      const headers = { cookie };
      assert.equal((await fetch(`${devtools.url}/`, { headers })).status, 200, "the page loads");
      assert.equal((await fetch(`${devtools.url}/assets/inspector.js`, { headers })).status, 200);
      assert.equal((await fetch(`${devtools.url}/api/inspect`, { headers })).status, 200);
      assert.equal((await fetch(`${devtools.url}/api/sessions`, { headers })).status, 200);

      const events = await fetch(`${devtools.url}/api/events`, { headers });
      assert.equal(events.status, 200, "EventSource needs no header: the cookie authorizes the stream");
      assert.match(events.headers.get("content-type") ?? "", /text\/event-stream/);
      await events.body?.cancel();

      // The bearer header still works for scripts.
      assert.equal((await fetch(`${devtools.url}/api/inspect`, { headers: { authorization: `Bearer ${TOKEN}` } })).status, 200);
    });
  });

  it("without a token there is no login URL", async () => {
    const agent = await createAgent({
      model: { provider: "mock", model: "offline" },
      packages: [mockProvider([[providerTextDelta("ok"), providerDone()]])],
    });
    const devtools = serveDevtools(agent, { port: 0 });
    try {
      assert.equal(devtools.loginUrl(), undefined);
      assert.equal((await fetch(`${devtools.url}/?code=anything`)).status, 200, "the page ignores a code without a token");
    } finally {
      await devtools.close();
      await agent.dispose();
    }
  });
});
