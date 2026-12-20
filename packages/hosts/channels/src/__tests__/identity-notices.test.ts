import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { createAgent, createMemorySessionStore, type ModelProvider, providerDone, providerTextDelta } from "@arnilo/prism";
import { providerPackage } from "@arnilo/prism/provider-kit";
import { connectDiscord } from "../discord.js";
import { CHANNEL_POLICY_REQUIRED_CODE, ChannelPolicyRequiredError } from "../index.js";
import { connectSignal } from "../signal.js";
import { connectSlack, parseSlackBlockActions, parseSlackEventCallback } from "../slack.js";
import { connectTelegram } from "../telegram.js";
import type { ChannelAuthorizeInput, ChannelConnectionHandle } from "../types.js";

process.env.TEST_T7_SLACK_BOT = "xoxb-t7-slack-bot-token";
process.env.TEST_T7_SLACK_SIGNING = "t7-slack-signing-secret-0123456789";
process.env.TEST_T7_DISCORD_BOT = "t7-discord-bot-token";
process.env.TEST_T7_TELEGRAM = "123456:t7-telegram-token";
process.env.TEST_T7_SIGNAL = "+15550007777";

async function agent() {
  const provider: ModelProvider = {
    id: "mock",
    async *generate() {
      yield providerTextDelta("ok");
      yield providerDone();
    },
  };
  return await createAgent({
    id: "t7-agent",
    model: { provider: "mock", model: "demo" },
    packages: [providerPackage("t7-provider", [provider])],
    slots: { store: createMemorySessionStore() },
  });
}

const deny = () => false as const;
const noFetch = (async () => new Response("{}", { status: 500 })) as unknown as typeof fetch;

describe("plan 263 Task 7: channel identity and notices", () => {
  it("slack_connect_guest_has_its_own_team_and_external_flag", async () => {
    const guest = {
      type: "event_callback",
      team_id: "T1",
      enterprise_id: "E1",
      is_ext_shared_channel: true,
      event_id: "EvGuest",
      event: { type: "app_mention", user: "U9", user_team: "T9", channel: "C1", ts: "1700000100.000100", text: "<@UBOT> hi" },
    };
    const event = parseSlackEventCallback("slack-default", guest);
    assert.equal(event?.externalActorId, "T9:U9");
    assert.equal(event?.externalConversationId, "T1:C1", "the conversation stays in the installing team");
    assert.deepEqual(
      { ...event?.claims },
      {
        platform: "slack",
        teamId: "T1",
        userTeamId: "T9",
        enterpriseId: "E1",
        isExternalShared: true,
        channelType: "channel",
        eventType: "app_mention",
      },
    );

    // A member of the installing team in an ordinary channel.
    const member = parseSlackEventCallback("slack-default", {
      ...guest,
      is_ext_shared_channel: undefined,
      enterprise_id: undefined,
      event: { ...guest.event, user: "U1", user_team: undefined },
    });
    assert.equal(member?.externalActorId, "T1:U1");
    assert.equal(member?.claims?.userTeamId, "T1");
    assert.equal(member?.claims?.isExternalShared, false);
    assert.equal("enterpriseId" in (member?.claims ?? {}), false);

    // The guest's button click carries the same actor and flags, so it cannot pass as a member.
    const click = parseSlackBlockActions("slack-default", {
      type: "block_actions",
      team: { id: "T1" },
      enterprise: { id: "E1" },
      user: { id: "U9", team_id: "T9" },
      channel: { id: "C1" },
      container: { type: "message", message_ts: "1700000100.000200", channel_id: "C1" },
      message: { ts: "1700000100.000200" },
      actions: [{ action_id: "prism_0", type: "button", value: `p:a:${"x".repeat(43)}`, action_ts: "1700000101.000001" }],
    });
    assert.equal(click?.externalActorId, "T9:U9");
    assert.equal(click?.claims?.userTeamId, "T9");
    assert.equal(click?.claims?.isExternalShared, true);
    assert.equal(click?.claims?.enterpriseId, "E1");

    // A host that authorizes "team T1 only" on userTeamId refuses the guest end to end.
    const seen: ChannelAuthorizeInput[] = [];
    const slack = await connectSlack(await agent(), {
      token: "env:TEST_T7_SLACK_BOT",
      signingSecret: "env:TEST_T7_SLACK_SIGNING",
      fetch: noFetch,
      authorize: (input) => {
        seen.push(input);
        return false;
      },
    });
    try {
      const admission = (await slack.handleVerified(guest)) as { status: string };
      assert.equal(admission.status, "denied");
      assert.equal(seen[0]?.claims?.userTeamId, "T9");
      assert.equal(seen[0]?.claims?.isExternalShared, true);
    } finally {
      await slack.close();
    }
  });

  it("connect_signal_without_policy_fails_with_code", async () => {
    const base = {
      authorize: deny,
      account: "env:TEST_T7_SIGNAL",
      socketPath: "/run/prism/signal.sock",
      connect: () => {
        throw new Error("no socket");
      },
    };
    for (const policy of [
      undefined,
      { acceptableUse: "operator_approved", gplDistribution: "unknown", termsVersion: "v1" },
      { acceptableUse: "operator_approved", gplDistribution: "operator_approved", termsVersion: "" },
    ]) {
      await assert.rejects(
        connectSignal(await agent(), { ...base, policy } as never),
        (error: unknown) =>
          error instanceof ChannelPolicyRequiredError &&
          error instanceof TypeError &&
          error.code === CHANNEL_POLICY_REQUIRED_CODE &&
          error.code === "ERR_PRISM_CHANNEL_POLICY_REQUIRED" &&
          /explicit operator policy and GPL attestation/.test(error.message),
      );
    }
    // The policy is checked before the account ref is resolved: an unresolvable ref still reports the policy.
    await assert.rejects(
      connectSignal(await agent(), { ...base, account: "env:TEST_T7_SIGNAL_UNSET" } as never),
      (error: unknown) => error instanceof ChannelPolicyRequiredError,
    );
    const attested = await connectSignal(await agent(), {
      ...base,
      policy: { acceptableUse: "operator_approved", gplDistribution: "operator_approved", termsVersion: "v1" },
    });
    await attested.close();
  });

  it("handle_verified_is_the_only_pre_parsed_entry", async () => {
    const handles: [string, ChannelConnectionHandle][] = [
      [
        "slack",
        await connectSlack(await agent(), {
          token: "env:TEST_T7_SLACK_BOT",
          signingSecret: "env:TEST_T7_SLACK_SIGNING",
          fetch: noFetch,
          authorize: deny,
        }),
      ],
      [
        "discord",
        await connectDiscord(await agent(), { token: "env:TEST_T7_DISCORD_BOT", applicationId: "1", fetch: noFetch, authorize: deny }),
      ],
      ["telegram", await connectTelegram(await agent(), { token: "env:TEST_T7_TELEGRAM", fetch: noFetch, authorize: deny })],
      [
        "signal",
        await connectSignal(await agent(), {
          account: "env:TEST_T7_SIGNAL",
          socketPath: "/run/prism/signal.sock",
          policy: { acceptableUse: "operator_approved", gplDistribution: "operator_approved", termsVersion: "v1" },
          connect: () => {
            throw new Error("no socket");
          },
          authorize: deny,
        }),
      ],
    ];
    const preParsed = {
      connectionId: "x",
      externalConversationId: "c",
      externalActorId: "a",
      eventId: "e1",
      text: "hi",
      receivedAt: new Date().toISOString(),
    };
    for (const [name, handle] of handles) {
      try {
        assert.equal("handle" in handle, false, `${name}: the old handle(update) is gone`);
        await assert.rejects(
          handle.handleVerified(new Request("https://bot.example.test/hook", { method: "POST", body: "{}" })),
          (error: unknown) => error instanceof TypeError && /handleRequest/.test(error.message),
          `${name}: a Request never reaches the trusted entry`,
        );
        await assert.rejects(
          handle.handleRequest(preParsed as unknown as Request),
          (error: unknown) => error instanceof TypeError && /handleVerified/.test(error.message),
          `${name}: pre-parsed input never reaches the signed entry`,
        );
        // A request with no signature is refused (Signal has no HTTP entry at all).
        const unsigned = await handle.handleRequest(new Request("https://bot.example.test/hook", { method: "POST", body: "{}" }));
        assert.equal(unsigned.status, name === "signal" ? 404 : 401, `${name}: unsigned request`);
        // Pre-parsed input goes through admission (and is denied here by authorize).
        const admission = (await handle.handleVerified(preParsed)) as { status: string } | undefined;
        assert.equal(admission?.status, "denied", `${name}: pre-parsed input is admitted through authorize`);
      } finally {
        await handle.close();
      }
    }
  });
});
