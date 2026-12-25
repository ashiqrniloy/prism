// Plan 263 Task 10: the internal channel adapter kit — one copy of each shared helper, adapter files
// under the split cap, and one capped send retry for every adapter.

import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { RetryAfterCapError, sendWithRetry } from "../adapter-kit.js";
import { createDiscordAdapter } from "../discord.js";
import { createSlackAdapter } from "../slack.js";

const SRC = fileURLToPath(new URL("..", import.meta.url));
const ADAPTER_FILES = [
  "slack.ts",
  "slack-wire.ts",
  "discord.ts",
  "discord-wire.ts",
  "discord-gateway.ts",
  "signal.ts",
  "signal-wire.ts",
  "telegram.ts",
  ...readdirSync(join(SRC, "telegram")).map((file) => `telegram/${file}`),
  ...readdirSync(join(SRC, "teams")).map((file) => `teams/${file}`),
  ...readdirSync(join(SRC, "google-chat")).map((file) => `google-chat/${file}`),
  "platform-http.ts",
  ...readdirSync(join(SRC, "twilio")).map((file) => `twilio/${file}`),
  ...readdirSync(join(SRC, "email")).map((file) => `email/${file}`),
];

function source(file: string): string {
  return readFileSync(join(SRC, file), "utf8");
}

function channelFiles(): string[] {
  const top = readdirSync(SRC).filter((file) => file.endsWith(".ts"));
  return [
    ...top,
    ...["telegram", "teams", "twilio", "google-chat", "email"].flatMap((dir) =>
      readdirSync(join(SRC, dir)).map((file) => `${dir}/${file}`),
    ),
  ];
}

describe("plan 263 Task 10 adapter kit", () => {
  it("adapters_share_one_constant_time_compare", () => {
    for (const file of ADAPTER_FILES) {
      const text = source(file);
      assert.ok(!text.includes("timingSafeEqual"), `${file} compares secrets itself`);
      assert.ok(
        !/function (constantTimeEqual|readBody|apiOrigin|boundedInteger|delay|draftText|chunkText)\(/.test(text),
        `${file} keeps a copy`,
      );
      assert.ok(!text.includes("MAX_RETRY_AFTER_SECONDS"), `${file} keeps its own retry_after clamp`);
    }
    assert.match(source("slack.ts"), /constantTimeEqual,?[\s\S]*from "\.\/adapter-kit\.js"/);
    assert.match(source("telegram/webhook.ts"), /constantTimeEqual[\s\S]*from "\.\.\/adapter-kit\.js"/);
  });

  it("scopeOf and scopeTag exist once", () => {
    for (const file of channelFiles()) {
      const text = source(file);
      const definitions = (text.match(/function (scopeOf|scopeTag|scope)\(/g) ?? []).length;
      assert.equal(definitions, file === "state.ts" ? 2 : 0, `${file} defines ${definitions} scope helpers`);
    }
  });

  it("channel_files_stay_under_600_lines", () => {
    for (const file of [...ADAPTER_FILES, "adapter-kit.ts"]) {
      const lines = source(file).split("\n").length - 1;
      assert.ok(lines <= 600, `${file} has ${lines} lines`);
    }
    // The runtime modules keep the repo's 800-line split cap.
    for (const file of channelFiles()) {
      const lines = source(file).split("\n").length - 1;
      assert.ok(lines <= 800, `${file} has ${lines} lines`);
    }
  });

  it("sendWithRetry waits out a wait under the cap and refuses one over it at once", async () => {
    const signal = new AbortController().signal;
    let calls = 0;
    const value = await sendWithRetry(
      async () => {
        calls += 1;
        if (calls === 1) throw Object.assign(new Error("429"), { wait: 5 });
        return "sent";
      },
      { maxAttempts: 5, maxRetryAfterMs: 10, signal, retryAfterMs: (error: unknown) => (error as { wait?: number }).wait },
    );
    assert.equal(value, "sent");
    assert.equal(calls, 2);
    const started = Date.now();
    await assert.rejects(
      sendWithRetry(
        async () => {
          throw Object.assign(new Error("429"), { wait: 3_600_000 });
        },
        { maxAttempts: 5, maxRetryAfterMs: 60_000, signal, retryAfterMs: (error: unknown) => (error as { wait?: number }).wait },
      ),
      (error: unknown) => error instanceof RetryAfterCapError && error.seconds === 3600,
    );
    assert.ok(Date.now() - started < 1_000, "an over-cap wait is never slept");
  });

  it("slack_over_cap_retry_after_settles_delivery_failed", async () => {
    let posts = 0;
    const adapter = createSlackAdapter({
      connectionId: "slack-default",
      botToken: async () => "xoxb-test-token",
      fetch: (async () => {
        posts += 1;
        return new Response("{}", { status: 429, headers: { "retry-after": "3600" } });
      }) as unknown as typeof globalThis.fetch,
    });
    const result = await adapter.send({
      connectionId: "slack-default",
      externalConversationId: "T1:C1",
      kind: "final",
      text: "hello",
    });
    assert.deepEqual(result, { delivered: false, reason: "slack_rate_limited:retry_after_3600s" });
    assert.equal(posts, 1, "nothing is retried past the cap");
  });

  it("discord_over_cap_retry_after_settles_delivery_failed", async () => {
    let posts = 0;
    const adapter = createDiscordAdapter({
      connectionId: "discord-default",
      botToken: async () => "discord-test-token",
      applicationId: "123456789012345678",
      maxRetryAfterMs: 30_000,
      fetch: (async () => {
        posts += 1;
        return Response.json({ message: "You are being rate limited.", retry_after: 120, global: false }, { status: 429 });
      }) as unknown as typeof globalThis.fetch,
    });
    const reply = {
      connectionId: "discord-default",
      externalConversationId: "dm:223456789012345678",
      kind: "final" as const,
      text: "hello",
    };
    assert.deepEqual(await adapter.send(reply), { delivered: false, reason: "discord_rate_limited:retry_after_120s" });
    assert.equal(posts, 1);
    // The route's bucket now blocks it for 120 s: the next send is refused without a request or a wait.
    const started = Date.now();
    const second = await adapter.send(reply);
    assert.equal(second.delivered, false);
    assert.match(String(second.reason), /^discord_rate_limited:retry_after_\d+s$/);
    assert.equal(posts, 1);
    assert.ok(Date.now() - started < 1_000);
  });
});
