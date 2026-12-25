import assert from "node:assert/strict";
import { test } from "bun:test";
import {
  type ContentBlock,
  collectFileOperations,
  createSessionEntry,
  formatFileOperations,
  type Message,
  type SessionEntry,
} from "@arnilo/prism";
import { serializeCompactionConversation } from "../serialize.js";
import { estimateMessageTokens } from "../tokens.js";

const timestamp = "2026-01-01T00:00:00.000Z";

function entry(id: string, message: Message): SessionEntry {
  return createSessionEntry({ id, sessionId: "s1", timestamp, kind: "message", message });
}

test("serialize_compaction_conversation_prevents_continuation_and_truncates_tool_results", () => {
  const text = serializeCompactionConversation(
    [
      entry("u1", { role: "user", content: [{ type: "text", text: "please inspect" }] }),
      entry("a2", {
        role: "assistant",
        content: [
          { type: "thinking", text: "checking" },
          { type: "tool_call", id: "call-1", name: "read", arguments: { path: "src/a.ts" } },
        ],
      }),
      entry("t3", { role: "tool", content: [{ type: "tool_result", toolCallId: "call-1", name: "read", result: "x".repeat(20) }] }),
    ],
    { maxToolResultChars: 5 },
  );

  assert.match(text, /\[User\]/);
  assert.match(text, /\[Assistant thinking\]/);
  assert.match(text, /\[Assistant tool call\]/);
  assert.match(text, /\[Tool result\]/);
  assert.match(text, /characters truncated/);
});

test("serialize_compaction_conversation_redacts_known_secrets", () => {
  const text = serializeCompactionConversation([entry("u1", { role: "user", content: [{ type: "text", text: "token secret-value" }] })], {
    secrets: ["secret-value"],
  });

  assert.equal(text.includes("secret-value"), false);
  assert.equal(text.includes("[REDACTED]"), true);
});

test("file_operation_tracking_collects_read_and_modified_paths", () => {
  const details = collectFileOperations([
    {
      role: "assistant",
      content: [
        { type: "tool_call", id: "1", name: "read", arguments: { path: "src/a.ts" } },
        { type: "tool_call", id: "2", name: "read", arguments: { path: "src/b.ts" } },
        { type: "tool_call", id: "3", name: "edit", arguments: { path: "src/a.ts" } },
        { type: "tool_call", id: "4", name: "write", arguments: { path: "src/c.ts" } },
      ],
    },
  ]);

  assert.deepEqual(details.readFiles, ["src/b.ts"]);
  assert.deepEqual(details.modifiedFiles, ["src/a.ts", "src/c.ts"]);
  assert.match(formatFileOperations(details), /<read-files>/);
  assert.match(formatFileOperations(details), /<modified-files>/);
});

test("server_tools_are_serialized_without_wire_and_estimated_with_it", () => {
  const block: ContentBlock = {
    type: "server_tool",
    id: "s1",
    name: "web_search",
    input: { query: "shannon" },
    result: [{ url: "https://example.com" }],
    status: "completed",
  };
  const text = serializeCompactionConversation([
    entry("a1", {
      role: "assistant",
      content: [
        { ...block, wire: { encrypted_content: "ENC" } },
        { type: "video", url: "https://example.com/v" },
      ],
    }),
  ]);
  assert.match(text, /\[Server tool\]\nweb_search completed \{"query":"shannon"\}: \[\{"url":"https:\/\/example\.com"\}\]/);
  assert.match(text, /\[Image\]/);
  assert.ok(!text.includes("ENC"));
  const raw = { ...block, wire: { encrypted_content: "e f ".repeat(2_000) } };
  assert.ok(
    estimateMessageTokens({ role: "assistant", content: [raw] }) > estimateMessageTokens({ role: "assistant", content: [block] }) + 500,
    "a replay is billed for the raw block",
  );
});
