/**
 * Tests only (`dev-check-live.test.mjs`): a preload that stands in for every model host and for the OS keychain of this
 * process, so a live child runs end to end with no network, no key and no spend. It is loaded before the cash guard, which
 * therefore wraps it as it wraps the real `fetch`. A host it does not know is refused, so no test can leave the machine.
 */
import { appendFileSync } from "node:fs";
import { createEmptyVault, serializeVault, upsertCredentialEntry } from "../../packages/extensions/keyring/src/vault.ts";

Bun.plugin({
  name: "dev-check-mock-keychain",
  setup(build) {
    build.module("@napi-rs/keyring", () => ({
      loader: "object",
      exports: {
        AsyncEntry: class {
          async getSecret() {
            const record = {
              v: 1,
              clientId: "mock-client",
              hostId: "mock-host",
              access: "mock-access-4c1f",
              refresh: "mock-refresh-9d2e",
              expires: Date.now() + 86_400_000,
              scope: "mock",
            };
            const credential = {
              type: "bearer",
              value: record.access,
              metadata: { refresh: record.refresh, expires: record.expires, oauthMetadata: record },
            };
            const names = ["openai-codex", "keyring:openai-codex"];
            return serializeVault(names.reduce((vault, name) => upsertCredentialEntry(vault, { name, credential }), createEmptyVault()));
          }
          async setSecret() {
            throw new Error("dev-check mock keychain: nothing is written");
          }
        },
      },
    }));
  },
});

const inner = globalThis.fetch;
const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);
const INPUT = 2_000;
const OUTPUT = 20;
/** After this many model calls the account's window is spent: how a test stops a job halfway. */
const LIMIT = Number(process.env.DEV_CHECK_MOCK_LIMIT ?? Number.POSITIVE_INFINITY);
let calls = 0;
/** Where to write the fields a model call carried beside its text, as they would have left the machine. */
const WIRE = process.env.DEV_CHECK_MOCK_WIRE;
const FIELDS = ["model", "max_tokens", "temperature", "reasoning", "reasoning_effort", "thinking", "parallel_tool_calls", "service_tier"];
const record = (body) =>
  WIRE &&
  appendFileSync(WIRE, `${JSON.stringify(Object.fromEntries(FIELDS.filter((key) => key in body).map((key) => [key, body[key]])))}\n`);

const sse = (events) =>
  new Response(events.map(([name, data]) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" },
  });

function anthropic(body, text) {
  const usage = { input_tokens: INPUT, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: OUTPUT };
  const message = { id: "msg_1", type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, usage };
  if (!body.stream) return Response.json({ ...message, content: [{ type: "text", text }], stop_reason: "end_turn" });
  return sse([
    ["message_start", { type: "message_start", message }],
    ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }],
    ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } }],
    ["content_block_stop", { type: "content_block_stop", index: 0 }],
    ["message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: OUTPUT } }],
    ["message_stop", { type: "message_stop" }],
  ]);
}

/** What a judge says: the claim auditor asks for a label as JSON, the QA suites for a word. */
const verdict = (body) => (JSON.stringify(body).includes("partially-supported") ? '{"label":"supported"}' : "yes");

function responses(body, text) {
  const item = { id: "msg_1", type: "message", role: "assistant", content: [{ type: "output_text", text }] };
  const usage = { input_tokens: INPUT, input_tokens_details: { cached_tokens: 0 }, output_tokens: OUTPUT };
  const response = { id: "resp_1", object: "response", status: "completed", model: body.model, output: [item], usage };
  if (!body.stream) return Response.json(response);
  return sse([
    ["response.created", { type: "response.created", response: { ...response, status: "in_progress", output: [] } }],
    [
      "response.output_text.delta",
      { type: "response.output_text.delta", item_id: "msg_1", output_index: 0, content_index: 0, delta: text },
    ],
    ["response.output_item.done", { type: "response.output_item.done", output_index: 0, item }],
    ["response.completed", { type: "response.completed", response }],
  ]);
}

function chat(body, content) {
  const usage = { prompt_tokens: INPUT, completion_tokens: OUTPUT, total_tokens: INPUT + OUTPUT };
  const head = { id: "chat_1", model: body.model, created: 1 };
  if (!body.stream)
    return Response.json({
      ...head,
      object: "chat.completion",
      choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
      usage,
    });
  const chunks = [
    { ...head, object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }] },
    { ...head, object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
    { ...head, object: "chat.completion.chunk", choices: [], usage },
  ];
  return new Response(`${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`, {
    headers: { "content-type": "text/event-stream" },
  });
}

globalThis.fetch = async (input, init) => {
  const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
  if (LOOPBACK.has(url.hostname)) return inner(input, init);
  if (url.hostname === "api.anthropic.com" && url.pathname === "/v1/models")
    return Response.json({ data: [{ id: "claude-haiku-5-5", type: "model", max_input_tokens: 1_000_000, max_tokens: 64_000 }] });
  if (++calls > LIMIT) return Response.json({ error: { message: "usage limit reached" } }, { status: 402 });
  if (url.hostname === "api.anthropic.com" && url.pathname === "/v1/messages")
    return anthropic(JSON.parse(init?.body ?? (await input.text())), "Noted. Done.");
  if (url.hostname === "api.openai.com" && url.pathname === "/v1/models")
    return Response.json({
      models: [
        { slug: "gpt-6.1-terra", visibility: "list", context_window: 400_000, supported_reasoning_levels: ["low", "medium", "high"] },
      ],
    });
  const body = JSON.parse(init?.body ?? (await input.text()));
  if (url.hostname === "api.openai.com" && url.pathname === "/v1/responses") return responses(body, verdict(body));
  // Ergo judges; every other Bedrock model is a leg's: it answers, works for the memory and plays the user.
  if (/^bedrock-runtime\..*\.amazonaws\.com$/.test(url.hostname)) {
    record(body);
    return chat(body, body.model.includes("ergo") ? verdict(body) : "Noted. Done.");
  }
  throw new Error(`dev-check mock upstream: ${url.hostname} is not mocked`);
};
