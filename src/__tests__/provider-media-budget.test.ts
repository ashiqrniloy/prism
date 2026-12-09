import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import type { Message, ModelConfig } from "@arnilo/prism";
import { budgetProviderMedia, resolveProviderMediaMessages } from "../provider-kit/media.js";

// 1×1 PNG; decodes to 70 bytes.
const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
const model: ModelConfig = { provider: "fixture", model: "vision", capabilities: { input: ["text", "image"] } };

function screenshots(n: number): Message[] {
  const messages: Message[] = [{ role: "user", content: [{ type: "text", text: "browse" }] }];
  for (let i = 0; i < n; i++) {
    messages.push({ role: "assistant", content: [{ type: "tool_call", id: `c${i}`, name: "screenshot", arguments: {} }] });
    messages.push({
      role: "tool",
      content: [
        { type: "tool_result", toolCallId: `c${i}`, name: "screenshot", result: `shot ${i}` },
        { type: "image", data: png, mimeType: "image/png" },
      ],
    });
  }
  return messages;
}

function imageIndexes(messages: readonly Message[]): number[] {
  return messages.flatMap((message, index) => (message.content.some((block) => block.type === "image") ? [index] : []));
}

const NOTE = "[image omitted: older than this request's media budget]";

describe("budgetProviderMedia (plan 245 Task 4)", () => {
  it("returns_the_same_messages_within_budget", () => {
    const messages = screenshots(32);
    assert.equal(budgetProviderMedia(messages), messages);
  });

  it("omitted_set_is_stable_within_a_step", () => {
    const at33 = budgetProviderMedia(screenshots(33));
    assert.equal(imageIndexes(at33).length, 25);
    const firstKept = imageIndexes(at33)[0];
    for (let n = 34; n <= 40; n++) {
      const view = budgetProviderMedia(screenshots(n));
      assert.equal(imageIndexes(view).length, n - 8, `${n} screenshots omit exactly the oldest 8`);
      assert.equal(imageIndexes(view)[0], firstKept);
      assert.deepEqual(view.slice(0, at33.length - 2), at33.slice(0, at33.length - 2), "the shared prefix is identical");
    }
    assert.equal(imageIndexes(budgetProviderMedia(screenshots(41))).length, 41 - 16, "the next step omits 8 more");
    const notes = at33.flatMap((message) => message.content.filter((block) => block.type === "text" && block.text === NOTE));
    assert.equal(notes.length, 8);
  });

  it("byte_budget_omits_oldest_first", () => {
    const messages: Message[] = Array.from({ length: 5 }, (_, i) => ({
      role: "user",
      content: [
        { type: "text", text: `turn ${i}` },
        { type: "image", data: png, mimeType: "image/png" },
      ],
    }));
    // 5 × 70 bytes over a 210-byte budget; step = floor(8 / 4) = 2, so the oldest 2 go.
    const view = budgetProviderMedia(messages, { bounds: { maxItems: 8, maxRequestBytes: 210 } });
    assert.deepEqual(imageIndexes(view), [2, 3, 4]);
    assert.deepEqual(view[0]!.content[1], { type: "text", text: NOTE });
    assert.deepEqual(view[0]!.content[0], { type: "text", text: "turn 0" });
  });

  it("single_oversize_item_still_fails", async () => {
    const messages: Message[] = [{ role: "user", content: [{ type: "image", data: png, mimeType: "image/png" }] }];
    const view = budgetProviderMedia(messages, { bounds: { maxItems: 32 } });
    assert.equal(view, messages);
    await assert.rejects(
      resolveProviderMediaMessages(view, model, { bounds: { maxItemBytes: 10 } }),
      (error: Error & { code?: string }) => {
        assert.equal(error.code, "item_too_large");
        return true;
      },
    );
  });

  it("stored_branch_is_unchanged", () => {
    const messages = screenshots(40);
    const before = JSON.stringify(messages);
    budgetProviderMedia(messages);
    assert.equal(JSON.stringify(messages), before);
    assert.equal(imageIndexes(messages).length, 40);
  });

  it("budgeted_view_resolves_within_the_item_cap", async () => {
    const view = budgetProviderMedia(screenshots(33));
    const resolved = await resolveProviderMediaMessages(view, model);
    assert.equal(resolved.size, 25);
  });
});
