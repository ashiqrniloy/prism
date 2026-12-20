// Plan 263 Task 4: `connectTelegram` took six options it never read (`ownership`, `stateStore`,
// `deliveryJournal`, `approvalStore`, `pairingStore`, `pairing.ttlMs`). No other connect function or the
// runtime has them: the runtime derives its journals, approvals and pairings from `checkpoints`. They are
// removed, so passing one is a type error, and the one durable seam (`checkpoints`) is shown to carry all of it.

import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import {
  askEveryTool,
  createAgent,
  createMemorySessionStore,
  providerDone,
  providerTextDelta,
  providerToolCall,
  toolCallContent,
} from "@arnilo/prism";
import { providerPackage } from "@arnilo/prism/provider-kit";
import type { CheckpointStore } from "../checkpoint-contract.js";
import { type ChannelAuthorization, type ChannelAuthorizeInput, connectTelegram, type TelegramConnectOptions } from "../index.js";
import { createMemoryCheckpointStore } from "../memory-stores.js";
import { CHANNEL_JOURNAL_NAMESPACES } from "../state.js";
import type { TelegramAdapterOptions } from "../telegram.js";

function allowSender(input: ChannelAuthorizeInput): ChannelAuthorization {
  return {
    identity: {
      tenantId: "default",
      userId: input.externalActorId,
      principal: { kind: "user", id: input.externalActorId },
      scopes: ["chat"],
      issuedAt: new Date(0).toISOString(),
      verified: true,
    },
    grantRevision: "1",
  };
}

describe("connectTelegram options", () => {
  it("removed_telegram_connect_options_are_type_errors", () => {
    const base = { token: "env:TELEGRAM_BOT_TOKEN", authorize: allowSender };
    const removed: TelegramConnectOptions[] = [
      // @ts-expect-error removed: never read; user ownership comes from `authorize`
      { ...base, ownership: { tenantId: "t" } },
      // @ts-expect-error removed: the runtime builds its state store from `checkpoints`
      { ...base, stateStore: {} },
      // @ts-expect-error removed: the runtime builds its delivery journal from `checkpoints`
      { ...base, deliveryJournal: {} },
      // @ts-expect-error removed: approvals live in `checkpoints`
      { ...base, approvalStore: {} },
      // @ts-expect-error removed: HostUi pairings are read from `checkpoints`
      { ...base, pairingStore: {} },
      // @ts-expect-error removed: a pairing's ttl is set by the host at `createChannelPairingStore().create`
      { ...base, pairing: { ttlMs: 600_000 } },
    ];
    assert.equal(removed.length, 6);
  });

  it("checkpoints_carry_bindings_operations_replies_and_approvals", async () => {
    process.env.TEST_TG_TOKEN_T4 = "123456:secret-token-t4";
    const inner = createMemoryCheckpointStore();
    const namespaces = new Set<string>();
    const checkpoints: CheckpointStore = {
      ...inner,
      saveCheckpoint: async (input) => {
        namespaces.add(input.namespace);
        return await inner.saveCheckpoint(input);
      },
    };
    let model = 0;
    const agent = await createAgent({
      hooks: askEveryTool(),
      id: "t4-agent",
      model: { provider: "mock", model: "demo" },
      slots: { store: createMemorySessionStore() },
      packages: [
        providerPackage("test-provider", [
          {
            id: "mock",
            async *generate() {
              model += 1;
              if (model === 1) yield providerToolCall(toolCallContent("tool-call-1", "write", {}));
              else yield providerTextDelta("done");
              yield providerDone();
            },
          },
        ]),
      ],
      tools: {
        add: [{ name: "write", parameters: { type: "object" }, execute: () => ({ toolCallId: "tool-call-1", name: "write", value: 1 }) }],
      },
    });
    const fetch = (async () => Response.json({ ok: true, result: { message_id: 1 } })) as NonNullable<TelegramAdapterOptions["fetch"]>;
    const handle = await connectTelegram(agent, { token: "env:TEST_TG_TOKEN_T4", authorize: allowSender, checkpoints, fetch });
    try {
      await handle.handleVerified({
        update_id: 1,
        message: { message_id: 1, text: "trigger tool", chat: { id: 101, type: "private" }, from: { id: 202, is_bot: false } },
      });
      await handle.drain();
      for (const namespace of [
        CHANNEL_JOURNAL_NAMESPACES.binding,
        CHANNEL_JOURNAL_NAMESPACES.operation,
        CHANNEL_JOURNAL_NAMESPACES.reply,
        CHANNEL_JOURNAL_NAMESPACES.control,
      ]) {
        assert.ok(namespaces.has(namespace), `${namespace} is written to the host's checkpoints`);
      }
    } finally {
      await handle.close();
      delete process.env.TEST_TG_TOKEN_T4;
    }
  });
});
