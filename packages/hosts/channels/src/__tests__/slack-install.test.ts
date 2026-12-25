import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import {
  type CredentialContext,
  type CredentialResolver,
  CredentialStoreUnavailableError,
  createAgent,
  createMemorySessionStore,
  providerDone,
  providerTextDelta,
  type Secret,
} from "@arnilo/prism";
import { providerPackage } from "@arnilo/prism/provider-kit";
import { type ChannelAdmissionRecord, ChannelTokenLiteralError, createMemoryCheckpointStore } from "../index.js";
import {
  connectSlack,
  createMemorySlackInstallationStore,
  createSlackInstaller,
  type SlackConnectOptions,
  type SlackInstallation,
  type SlackInstallerOptions,
} from "../slack.js";
import type { ChannelConnectionHandle } from "../types.js";

const SIGNING = "install-signing-secret-0123456789";
const CLIENT_SECRET = "install-client-secret-0123456789";
const STATE_KEY = "install-state-key-0123456789-0123456789";
process.env.TEST_INSTALL_SIGNING = SIGNING;
process.env.TEST_INSTALL_CLIENT_SECRET = CLIENT_SECRET;
process.env.TEST_INSTALL_STATE = STATE_KEY;
const TOKENS = { T1: "xoxb-team-one-0123456789", T2: "xoxb-team-two-0123456789" } as const;
const REDIRECT = "https://bot.example.test/slack/oauth_redirect";

/** A credentials slot that can write, and records the caller of every call. */
function vault() {
  const secrets = new Map<string, Secret>();
  const calls: { op: string; ref: string; ctx: CredentialContext }[] = [];
  const resolver: CredentialResolver = {
    resolve(ref, ctx) {
      calls.push({ op: "resolve", ref, ctx });
      const env = ref.startsWith("env:") ? process.env[ref.slice(4)] : undefined;
      return env === undefined ? secrets.get(ref) : { type: "api_key", value: env };
    },
    store(ref, secret, ctx) {
      calls.push({ op: "store", ref, ctx });
      secrets.set(ref, secret);
    },
    delete(ref, ctx) {
      calls.push({ op: "delete", ref, ctx });
      secrets.delete(ref);
    },
  };
  return { secrets, calls, resolver };
}

function fakeSlack(access: () => Record<string, unknown> = () => grant("T1")) {
  const calls: { method: string; body: Record<string, unknown>; auth: string | null }[] = [];
  let ts = 1000;
  const fetch = (async (input: unknown, init?: RequestInit) => {
    const method = String(input).split("/api/")[1] ?? "";
    const headers = new Headers(init?.headers);
    const raw = String(init?.body ?? "");
    const form = headers.get("content-type")?.startsWith("application/x-www-form-urlencoded") === true;
    const body = form ? Object.fromEntries(new URLSearchParams(raw)) : (JSON.parse(raw) as Record<string, unknown>);
    calls.push({ method, body, auth: headers.get("authorization") });
    if (method === "oauth.v2.access") return Response.json(access());
    ts += 1;
    return Response.json({ ok: true, ts: `1700000000.${ts}` });
  }) as typeof globalThis.fetch;
  return { calls, fetch, posts: () => calls.filter((call) => call.method === "chat.postMessage") };
}

function grant(team: keyof typeof TOKENS, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ok: true,
    access_token: TOKENS[team],
    token_type: "bot",
    scope: "chat:write,app_mentions:read",
    bot_user_id: `UBOT${team}`,
    app_id: "A1",
    team: { id: team, name: "Team" },
    enterprise: null,
    authed_user: { id: "U9" },
    ...extra,
  };
}

function installer(overrides: Partial<SlackInstallerOptions> = {}) {
  const store = createMemorySlackInstallationStore();
  const keys = vault();
  const slack = fakeSlack();
  const failures: (string | undefined)[][] = [];
  const handler = createSlackInstaller({
    clientId: "111.222",
    clientSecret: "env:TEST_INSTALL_CLIENT_SECRET",
    stateSecret: "env:TEST_INSTALL_STATE",
    redirectUrl: REDIRECT,
    scopes: ["chat:write", "app_mentions:read"],
    installations: store,
    credentials: keys.resolver,
    fetch: slack.fetch,
    onFailure: (...failure) => failures.push(failure),
    ...overrides,
  });
  const get = (url: string, method = "GET") => handler.handleRequest(new Request(url, { method }));
  const begin = async () => {
    const response = await get("https://bot.example.test/slack/install");
    assert.equal(response.status, 302);
    return new URL(response.headers.get("location") ?? "");
  };
  const finish = (state: string | null, code = "code-1") =>
    get(`${REDIRECT}?${new URLSearchParams({ code, ...(state === null ? {} : { state }) })}`);
  const state = async () => (await begin()).searchParams.get("state") ?? "";
  return { store, keys, slack, failures, handler, get, begin, finish, state };
}

let counter = 0;
function envelope(team: string, event: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  counter += 1;
  return { type: "event_callback", team_id: team, event_id: `Ev${counter}`, event_time: Math.floor(Date.now() / 1000), event, ...extra };
}
const mention = (team: string, text = "hi", event: Record<string, unknown> = {}) =>
  envelope(team, { type: "app_mention", user: "U1", channel: "C1", ts: `1700000100.${100 + counter}`, text: `<@UBOT> ${text}`, ...event });

async function post(handle: ChannelConnectionHandle, payload: unknown): Promise<number> {
  const body = JSON.stringify(payload);
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = `v0=${createHmac("sha256", SIGNING).update(`v0:${timestamp}:${body}`).digest("hex")}`;
  const headers = { "content-type": "application/json", "x-slack-request-timestamp": timestamp, "x-slack-signature": signature };
  return (await handle.handleRequest(new Request("https://bot.example.test/slack/events", { method: "POST", headers, body }))).status;
}

const installation = (team: keyof typeof TOKENS, at = new Date(Date.now() - 60_000)): SlackInstallation => ({
  teamId: team,
  botUserId: `UBOT${team}`,
  botTokenRef: `keyring:slack-bot-A1-${team}`,
  installedBy: "U9",
  scopes: ["chat:write"],
  installedAt: at.toISOString(),
});

async function connected(options: { teams?: (keyof typeof TOKENS)[]; answer?: string } & Partial<SlackConnectOptions> = {}) {
  const { teams = ["T1", "T2"], answer = "hello", ...connect } = options;
  const keys = vault();
  const memory = createMemorySlackInstallationStore();
  const finds: string[] = [];
  const store = {
    ...memory,
    async find(team: string) {
      finds.push(team);
      return await memory.find(team);
    },
  };
  for (const team of teams) {
    await store.save(installation(team));
    keys.secrets.set(`keyring:slack-bot-A1-${team}`, { type: "bearer", value: TOKENS[team] });
  }
  const seen = { model: 0 };
  const agent = await createAgent({
    id: "slack-install-agent",
    model: { provider: "mock", model: "demo" },
    slots: { store: createMemorySessionStore(), credentials: keys.resolver },
    packages: [
      providerPackage("test-provider", [
        {
          id: "mock",
          async *generate() {
            seen.model += 1;
            yield providerTextDelta(answer);
            yield providerDone();
          },
        },
      ]),
    ],
  });
  const slack = fakeSlack();
  const records: ChannelAdmissionRecord[] = [];
  const handle = await connectSlack(agent, {
    signingSecret: "env:TEST_INSTALL_SIGNING",
    installations: store,
    fetch: slack.fetch,
    onAdmission: (record) => void records.push(record),
    auditRawIds: true,
    authorize: (input) => ({
      identity: {
        tenantId: "acme",
        userId: input.externalActorId,
        principal: { kind: "user", id: input.externalActorId },
        scopes: ["chat"],
        issuedAt: new Date(0).toISOString(),
        verified: true,
      },
      grantRevision: "1",
    }),
    ...connect,
  });
  return { agent, handle, slack, store, keys, finds, records, seen };
}

describe("plan 270 Task 6: Slack installs in many workspaces", () => {
  it("two_teams_get_their_own_bot_tokens", async () => {
    const { handle, slack, finds, keys, seen } = await connected({ sendDrafts: true, draftIntervalMs: 100 });
    for (const team of ["T1", "T2", "T1"]) assert.equal(await post(handle, mention(team)), 200);
    await handle.drain();
    assert.equal(seen.model, 3);
    const auths = slack.calls.map((call) => call.auth);
    assert.deepEqual(new Set(auths), new Set([`Bearer ${TOKENS.T1}`, `Bearer ${TOKENS.T2}`]));
    assert.equal(slack.posts().filter((call) => call.body.text === "hello" && call.auth === `Bearer ${TOKENS.T2}`).length >= 1, true);
    // One store read and one credential read per team while the cache holds.
    assert.deepEqual([...finds].sort(), ["T1", "T2"]);
    const reads = keys.calls.filter((call) => call.op === "resolve" && call.ref.startsWith("keyring:"));
    assert.equal(reads.length, 2);
    assert.deepEqual(reads[0]?.ctx.principal, { kind: "service", id: "prism-slack-installer" });
    await handle.close();
  });

  it("installation_cache_expires_and_a_new_installation_is_seen_at_once", async () => {
    const { handle, finds, store, keys, slack } = await connected({ teams: ["T1"], installationCacheMs: 0 });
    await post(handle, mention("T1"));
    await handle.drain();
    assert.ok(finds.length >= 2, "0 reads the store on every call");
    await post(handle, mention("T2"));
    keys.secrets.set("keyring:slack-bot-A1-T2", { type: "bearer", value: TOKENS.T2 });
    await store.save(installation("T2"));
    await post(handle, mention("T2"));
    await handle.drain();
    assert.equal(slack.posts().filter((call) => call.auth === `Bearer ${TOKENS.T2}`).length, 1);
    await handle.close();
  });

  it("event_from_uninstalled_team_is_denied_and_acknowledged", async () => {
    const { handle, slack, records, seen } = await connected({ teams: ["T1"] });
    assert.equal(await post(handle, mention("T3")), 200);
    // The trusted entries refuse it too.
    assert.deepEqual(await handle.handleVerified(mention("T3")), { status: "denied", reason: "unknown_installation" });
    await handle.drain();
    assert.equal(seen.model, 0);
    assert.equal(slack.calls.length, 0);
    assert.deepEqual(
      records.map((record) => [record.status, record.reason, record.externalConversationId]),
      [
        ["denied", "unknown_installation", "T3:C1"],
        ["denied", "unknown_installation", "T3:C1"],
      ],
    );
    assert.equal(handle.runtime.diagnostics().denied, 2);
    await handle.close();
  });

  it("store_outage_leaves_the_event_unacknowledged", async () => {
    let down = true;
    const memory = createMemorySlackInstallationStore();
    await memory.save(installation("T1"));
    const { handle, seen } = await connected({
      installations: { ...memory, find: async (team) => (down ? Promise.reject(new Error("db down")) : memory.find(team)) },
    });
    const event = mention("T1");
    assert.equal(await post(handle, event), 503);
    down = false;
    assert.equal(await post(handle, event), 200);
    await handle.drain();
    assert.equal(seen.model, 1);
    await handle.close();
  });

  it("an_unreadable_token_leaves_the_event_unacknowledged", async () => {
    const { handle, keys, seen } = await connected({ teams: ["T1"] });
    keys.secrets.clear();
    const event = mention("T1");
    assert.equal(await post(handle, event), 503);
    keys.secrets.set("keyring:slack-bot-A1-T1", { type: "bearer", value: TOKENS.T1 });
    assert.equal(await post(handle, event), 200);
    await handle.drain();
    assert.equal(seen.model, 1);
    await handle.close();
  });

  it("app_uninstalled_deletes_the_installation", async () => {
    for (const event of [{ type: "app_uninstalled" }, { type: "tokens_revoked", tokens: { bot: ["UBOTT1"] } }]) {
      const { handle, store, keys, slack } = await connected();
      await post(handle, mention("T1"));
      await handle.drain();
      assert.equal(await post(handle, envelope("T1", event)), 200);
      assert.equal(await store.find("T1"), undefined);
      assert.equal(keys.secrets.has("keyring:slack-bot-A1-T1"), false);
      assert.notEqual(await store.find("T2"), undefined);
      const sent = slack.calls.length;
      assert.equal(await post(handle, mention("T1")), 200);
      await handle.drain();
      assert.equal(slack.calls.length, sent, "the cached token is gone");
      await handle.close();
    }
  });

  it("user_token_revocation_and_late_uninstall_keep_the_installation", async () => {
    const { handle, store } = await connected();
    await post(handle, envelope("T1", { type: "tokens_revoked", tokens: { oauth: ["U9"] } }));
    const beforeReinstall = Math.floor(Date.now() / 1000) - 3600;
    await post(handle, envelope("T1", { type: "app_uninstalled" }, { event_time: beforeReinstall }));
    assert.notEqual(await store.find("T1"), undefined);
    await handle.close();
  });

  it("follow_ups_use_the_teams_own_bot_user", async () => {
    const { handle, slack, seen } = await connected({ followUps: "thread" });
    const first = mention("T2", "start", { ts: "1700000500.100" });
    await post(handle, first);
    await handle.drain();
    const reply = (text: string, ts: string) =>
      envelope("T2", { type: "message", channel_type: "channel", user: "U1", channel: "C1", thread_ts: "1700000500.100", ts, text });
    await post(handle, reply("and more", "1700000501.100"));
    await post(handle, reply("<@UBOTT2> copy of a mention", "1700000502.100"));
    await handle.drain();
    assert.equal(seen.model, 2);
    assert.equal(
      slack.calls.some((call) => call.method === "auth.test"),
      false,
    );
    await handle.close();
  });

  it("token_and_installations_together_fail_construction", async () => {
    const { agent, handle, store } = await connected();
    const base = { signingSecret: "env:TEST_INSTALL_SIGNING", authorize: () => false as const };
    await assert.rejects(connectSlack(agent, { ...base, token: "env:TEST_INSTALL_SIGNING", installations: store }), TypeError);
    await assert.rejects(connectSlack(agent, base), TypeError);
    await handle.close();
  });
});

describe("plan 270 Task 6: Slack installer", () => {
  it("install_stores_the_token_as_a_credential_and_a_record_with_its_ref", async () => {
    const run = installer();
    const target = await run.begin();
    assert.equal(target.origin + target.pathname, "https://slack.com/oauth/v2/authorize");
    assert.equal(target.searchParams.get("client_id"), "111.222");
    assert.equal(target.searchParams.get("scope"), "chat:write,app_mentions:read");
    assert.equal(target.searchParams.get("redirect_uri"), REDIRECT);
    const done = await run.finish(target.searchParams.get("state"));
    assert.equal(done.status, 200);
    assert.deepEqual(run.slack.calls, [
      {
        method: "oauth.v2.access",
        body: { client_id: "111.222", client_secret: CLIENT_SECRET, code: "code-1", redirect_uri: REDIRECT },
        auth: null,
      },
    ]);
    const { installedAt, ...record } = (await run.store.find("T1")) as SlackInstallation;
    assert.ok(Date.now() - Date.parse(installedAt) < 60_000);
    assert.deepEqual(record, {
      teamId: "T1",
      botUserId: "UBOTT1",
      botTokenRef: "keyring:slack-bot-A1-T1",
      installedBy: "U9",
      scopes: ["chat:write", "app_mentions:read"],
    });
    assert.equal(run.keys.secrets.get("keyring:slack-bot-A1-T1")?.value, TOKENS.T1);
    const write = run.keys.calls.find((call) => call.op === "store");
    assert.deepEqual(write?.ctx.principal, { kind: "service", id: "prism-slack-installer" });
  });

  it("oauth_state_is_signed_expiring_and_single_use", async () => {
    const checkpoints = createMemoryCheckpointStore();
    for (const options of [{}, { checkpoints }]) {
      const run = installer(options);
      const state = await run.state();
      const [nonce, expires, mac] = state.split(".") as [string, string, string];
      const other = (await run.state()).split(".")[2];
      const forged = [null, "", "x", `${nonce}.${expires}.${other}`, `${nonce}.${Number(expires) + 1}.${mac}`];
      for (const bad of forged) assert.equal((await run.finish(bad)).status, 400);
      assert.equal(run.slack.calls.length, 0);

      const expired = `${nonce}.${Date.now() - 1}`;
      const signed = createHmac("sha256", STATE_KEY).update(`prism-slack-install:v1:${expired}`).digest("base64url");
      assert.equal((await run.finish(`${expired}.${signed}`)).status, 400);
      assert.ok(Number(expires) - Date.now() <= 10 * 60_000);

      const both = await Promise.all([run.finish(state), run.finish(state)]);
      assert.deepEqual(both.map((response) => response.status).sort(), [200, 400]);
      assert.equal((await run.finish(state)).status, 400);
      assert.equal(run.slack.calls.length, 1);
      assert.deepEqual(new Set(run.failures.map(([failure]) => failure)), new Set(["invalid_state"]));
    }
    // A shared store also refuses the state in another process.
    const first = installer({ checkpoints });
    const state = await first.state();
    assert.equal((await first.finish(state)).status, 200);
    assert.equal((await installer({ checkpoints }).finish(state)).status, 400);
  });

  it("refuses_org_installs_rotating_tokens_and_bad_answers_with_a_fixed_page", async () => {
    const cases: [Record<string, unknown>, string, string?][] = [
      [grant("T1", { team: null, is_enterprise_install: true, enterprise: { id: "E1" } }), "org_install_unsupported"],
      [grant("T1", { refresh_token: "xoxe-1", expires_in: 43_200 }), "token_rotation_unsupported"],
      [{ ok: false, error: "invalid_code" }, "exchange_failed", "invalid_code"],
      [grant("T1", { team: {} }), "exchange_failed"],
      [grant("T1", { token_type: "user" }), "exchange_failed"],
    ];
    for (const [answer, failure, slackError] of cases) {
      const run = installer({ fetch: fakeSlack(() => answer).fetch });
      const response = await run.finish(await run.state());
      assert.notEqual(response.status, 200);
      assert.deepEqual(run.failures, [[failure, slackError]]);
      assert.equal(run.keys.secrets.size, 0);
      assert.equal(await run.store.find("T1"), undefined);
    }
  });

  it("failed_save_removes_the_token_of_a_first_install_only", async () => {
    const memory = createMemorySlackInstallationStore();
    const installations = { ...memory, save: async () => Promise.reject(new Error("db down")) };
    const first = installer({ installations });
    assert.equal((await first.finish(await first.state())).status, 503);
    assert.equal(first.keys.secrets.size, 0);
    await memory.save(installation("T1"));
    const again = installer({ installations });
    assert.equal((await again.finish(await again.state())).status, 503);
    assert.equal(again.keys.secrets.size, 1);
  });

  it("answers_only_get_on_its_two_paths", async () => {
    const run = installer();
    assert.equal((await run.get("https://bot.example.test/other")).status, 404);
    assert.equal((await run.get("https://bot.example.test/slack/install", "POST")).status, 405);
    assert.equal((await run.get(REDIRECT, "POST")).status, 405);
    const declined = await run.get(`${REDIRECT}?error=%3Cscript%3E&state=${await run.state()}`);
    assert.equal(declined.status, 400);
    assert.equal(await declined.text(), "The Slack app was not installed.");
  });

  it("literal_secrets_and_a_read_only_credentials_slot_fail_construction", async () => {
    assert.throws(() => installer({ clientSecret: "shhh" }), ChannelTokenLiteralError);
    assert.throws(() => installer({ stateSecret: "shhh" }), ChannelTokenLiteralError);
    assert.throws(() => installer({ credentials: { resolve: () => undefined } }), CredentialStoreUnavailableError);
    assert.throws(() => installer({ credentials: undefined }), CredentialStoreUnavailableError);
    assert.throws(() => installer({ redirectUrl: "http://bot.example.test/cb" }), TypeError);
    assert.throws(() => installer({ scopes: [] }), TypeError);
    process.env.TEST_INSTALL_WEAK = "short";
    const weak = installer({ stateSecret: "env:TEST_INSTALL_WEAK" });
    assert.equal((await weak.get("https://bot.example.test/slack/install")).status, 503);
    assert.deepEqual(weak.failures, [["secret_unavailable", undefined]]);
  });

  it("bot_token_never_appears_in_records_events_or_errors", async () => {
    const leaks = [TOKENS.T1, CLIENT_SECRET, STATE_KEY];
    const clean = (what: string, value: unknown) => {
      const text = typeof value === "string" ? value : JSON.stringify(value);
      for (const leak of leaks) assert.equal(text.includes(leak), false, `${what} holds a secret`);
    };
    const run = installer();
    const target = await run.begin();
    clean("install redirect", target.href);
    const done = await run.finish(target.searchParams.get("state"));
    clean("redirect page", `${await done.text()}${JSON.stringify([...done.headers])}`);
    clean("installation record", await run.store.find("T1"));
    const noisy = async () => {
      throw new Error(`cannot write ${TOKENS.T1}`);
    };
    const broken = installer({ credentials: { ...vault().resolver, store: noisy } });
    clean("error page", await (await broken.finish(await broken.state())).text());
    clean("failures", broken.failures);

    // A token first read after the connection opened is masked in what the agent says and in the journal.
    const checkpoints = createMemoryCheckpointStore();
    const live = await connected({ answer: `my token is ${TOKENS.T1}`, checkpoints });
    const events: unknown[] = [];
    await post(live.handle, mention("T1"));
    await live.handle.drain();
    events.push(
      live.records,
      live.slack.calls.map((call) => call.body),
      (await checkpoints.listCheckpoints({ limit: 1000 })).items,
    );
    clean("events, replies and journal", events);
    assert.match(JSON.stringify(live.slack.posts()), /REDACTED/);
    await live.handle.close();
  });
});
