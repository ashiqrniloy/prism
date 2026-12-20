// Plan 263 Task 2 (CH-S2): Telegram media is prepared only after admission authorizes the sender.

import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { createAgent, createMemorySessionStore, providerDone, providerTextDelta } from "@arnilo/prism";
import { providerPackage } from "@arnilo/prism/provider-kit";
import { connectTelegram, createChannelRuntime } from "../index.js";
import { createMemoryCheckpointStore, createMemoryLeaseStore } from "../memory-stores.js";
import { createTelegramAdapter, createTelegramWebhookHandler, type TelegramAdapterOptions } from "../telegram.js";
import type { ChannelAuthorization, ChannelAuthorizeInput } from "../types.js";

type TelegramFetch = NonNullable<TelegramAdapterOptions["fetch"]>;
const ALLOWED_ACTOR = "202";

function voice(updateId: number, actor: number): Record<string, unknown> {
  return {
    update_id: updateId,
    message: {
      chat: { id: actor, type: "private" },
      from: { id: actor, is_bot: false },
      voice: { file_id: `voice-${updateId}`, file_size: 3, mime_type: "audio/ogg" },
    },
  };
}

function authorize(input: ChannelAuthorizeInput): ChannelAuthorization | false {
  if (input.externalActorId !== ALLOWED_ACTOR) return false;
  return {
    identity: {
      tenantId: "tenant-1",
      userId: "user-1",
      principal: { kind: "user", id: "user-1" },
      scopes: ["chat"],
      issuedAt: new Date(0).toISOString(),
      verified: true,
    },
    grantRevision: "grant-1",
  };
}

/** Fake Bot API that counts media work and serves one update batch to the poller. */
function bot(updates: readonly unknown[], counts: { getFile: number; download: number }): TelegramFetch {
  let polls = 0;
  return async (url, init) => {
    const path = new URL(typeof url === "string" ? url : url instanceof URL ? url.href : url.url).pathname;
    if (path.includes("/file/bot")) {
      counts.download += 1;
      return new Response(new Uint8Array([1, 2, 3]));
    }
    switch (path.split("/").at(-1)) {
      case "getMe":
        return Response.json({ ok: true, result: { id: 1 } });
      case "getWebhookInfo":
        return Response.json({ ok: true, result: { url: "" } });
      case "getUpdates":
        polls += 1;
        if (polls === 1) return Response.json({ ok: true, result: updates });
        return await new Promise<Response>((_, reject) =>
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true }),
        );
      case "getFile":
        counts.getFile += 1;
        return Response.json({ ok: true, result: { file_id: "f", file_size: 3, file_path: "voice/1.oga" } });
      default:
        return Response.json({ ok: true, result: { message_id: 1 } });
    }
  };
}

async function testAgent() {
  return await createAgent({
    id: "media-order",
    model: { provider: "mock", model: "demo" },
    slots: { store: createMemorySessionStore() },
    packages: [
      providerPackage("test-provider", [
        {
          id: "mock",
          async *generate() {
            yield providerTextDelta("ok");
            yield providerDone();
          },
        },
      ]),
    ],
  });
}

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("timed out");
}

describe("plan 263 Task 2 media after authorization", () => {
  it("denied_sender_media_is_never_prepared: polling, webhook and handle(update)", async () => {
    const counts = { getFile: 0, download: 0 };
    const transcribed: string[] = [];
    const transcribe = async () => {
      transcribed.push("call");
      return "spoken words";
    };
    const checkpoints = createMemoryCheckpointStore();
    const runtime = createChannelRuntime(await testAgent(), { checkpoints, authorize, deliver: () => ({ delivered: true }) });

    // Polling: one stranger, then the allowed sender.
    const adapter = createTelegramAdapter({
      connectionId: "telegram-main",
      botToken: async () => "123:token",
      checkpoints,
      leases: createMemoryLeaseStore(),
      cursorOwnership: { tenantId: "service" },
      apiOrigin: "https://telegram.test",
      fetch: bot([voice(1, 999), voice(2, Number(ALLOWED_ACTOR))], counts),
      transcribe,
    });
    const admissions: unknown[] = [];
    await adapter.start(async (event, options) => {
      const admission = await runtime.admit(event, options);
      admissions.push(admission);
      return admission;
    });
    await waitFor(() => admissions.length === 2);
    await adapter.stop();
    assert.deepEqual(admissions[0], { status: "denied", reason: "rejected" });
    assert.equal((admissions[1] as { status: string }).status, "accepted");
    assert.equal(transcribed.length, 1, "only the authorized sender's voice note is transcribed");
    assert.equal(counts.download, 1);

    // Webhook: a stranger's voice note is never downloaded or transcribed.
    const webhook = createTelegramWebhookHandler({
      connectionId: "telegram-main",
      botToken: async () => "123:token",
      webhookSecret: async () => "webhook-secret",
      apiOrigin: "https://telegram.test",
      fetch: bot([], counts),
      transcribe,
      admit: (event, options) => runtime.admit(event, options),
    });
    const response = await webhook(
      new Request("https://host.example/telegram", {
        method: "POST",
        headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": "webhook-secret" },
        body: JSON.stringify(voice(3, 999)),
      }),
    );
    assert.equal(response.status, 204);
    assert.equal(transcribed.length, 1);
    assert.equal(counts.getFile, 1);
    assert.equal(counts.download, 1);
    await runtime.drain();
    await runtime.stop();

    // connectTelegram's handle(update) with a raw update takes the same order.
    process.env.MEDIA_ORDER_TELEGRAM_TOKEN = "123:token";
    try {
      const handle = await connectTelegram(await testAgent(), {
        token: "env:MEDIA_ORDER_TELEGRAM_TOKEN",
        authorize,
        apiOrigin: "https://telegram.test",
        fetch: bot([], counts),
        transcribe,
      });
      assert.deepEqual(await handle.handleVerified(voice(4, 999)), { status: "denied", reason: "rejected" });
      await handle.close();
    } finally {
      delete process.env.MEDIA_ORDER_TELEGRAM_TOKEN;
    }
    assert.equal(transcribed.length, 1, "zero transcribe calls for a denied sender");
    assert.equal(counts.getFile, 1, "zero getFile calls for a denied sender");
    assert.equal(counts.download, 1, "zero downloads for a denied sender");
  });
});
