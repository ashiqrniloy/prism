import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { type ContentBlock, createAgent, createMemorySessionStore, providerDone, type SecretRedactor } from "@arnilo/prism";
import { providerPackage } from "@arnilo/prism/provider-kit";
import { createDiscordAdapter } from "../discord.js";
import { type ChannelLimits, type ChannelReply, type ChannelSendResult, createChannelRuntime } from "../index.js";
import { createMemoryCheckpointStore, createMemoryLeaseStore } from "../memory-stores.js";
import { collectReplyFiles } from "../outbound-files.js";
import { attachmentUri } from "../signal-wire.js";
import { connectSlack, createSlackAdapter } from "../slack.js";
import { createTelegramAdapter } from "../telegram.js";
import type { ChannelReplyFile } from "../types.js";

const PNG = Buffer.from("89504e470d0a1a0a", "hex");
const image = (extra: Partial<Extract<ContentBlock, { type: "image" }>> = {}): ContentBlock => ({
  type: "image",
  mimeType: "image/png",
  data: PNG.toString("base64"),
  ...extra,
});
const file = (extra: Partial<ChannelReplyFile> = {}): ChannelReplyFile => ({
  kind: "image",
  bytes: PNG,
  mimeType: "image/png",
  fileName: "chart.png",
  ...extra,
});
const identity = {
  tenantId: "acme",
  userId: "u1",
  principal: { kind: "user" as const, id: "u1" },
  scopes: ["chat"],
  issuedAt: new Date(0).toISOString(),
  verified: true as const,
};
const authorize = () => ({ identity, grantRevision: "1" });

async function agentAnswering(blocks: readonly ContentBlock[]) {
  return await createAgent({
    id: "files",
    model: { provider: "mock", model: "demo" },
    slots: { store: createMemorySessionStore() },
    packages: [
      providerPackage("test-provider", [
        {
          id: "mock",
          async *generate() {
            for (const content of blocks) yield { type: "content_delta" as const, content };
            yield providerDone();
          },
        },
      ]),
    ],
  });
}

async function answer(
  blocks: readonly ContentBlock[],
  options: {
    sendFiles?: boolean;
    limits?: ChannelLimits;
    redactor?: SecretRedactor;
    deliver?: (reply: ChannelReply) => ChannelSendResult;
  } = {},
) {
  const replies: ChannelReply[] = [];
  const runtime = createChannelRuntime(await agentAnswering(blocks), {
    authorize,
    checkpoints: createMemoryCheckpointStore(),
    sendFiles: options.sendFiles,
    limits: options.limits,
    redactor: options.redactor,
    deliver: (reply) => {
      replies.push(reply);
      return options.deliver?.(reply) ?? { delivered: true, messageId: "1" };
    },
  });
  await runtime.admit({ connectionId: "c", externalConversationId: "chat", externalActorId: "u1", eventId: "e1", text: "draw" });
  await runtime.drain();
  return { replies, runtime };
}

describe("plan 270 Task 2: files on the final reply", () => {
  it("final_message_images_are_uploaded_when_enabled", async () => {
    const calls: Array<{ url: string; type: string | null; auth: string | null; body: string }> = [];
    const fetch = (async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      const body = typeof init?.body === "string" ? init.body : Buffer.from(init?.body as Uint8Array).toString("hex");
      calls.push({ url, type: headers.get("content-type"), auth: headers.get("authorization"), body });
      if (url.endsWith("files.getUploadURLExternal"))
        return Response.json({ ok: true, upload_url: "https://files.slack.com/upload/v1/abc", file_id: "F1" });
      if (url.endsWith("files.completeUploadExternal")) return Response.json({ ok: true, files: [{ id: "F1" }] });
      if (url.startsWith("https://files.slack.com/")) return new Response("OK");
      return Response.json({ ok: true, ts: "1700000000.1" });
    }) as typeof globalThis.fetch;
    process.env.TEST_FILES_BOT = "xoxb-files-token";
    process.env.TEST_FILES_SIGNING = "files-signing-secret-0123456789";
    const connection = await connectSlack(await agentAnswering([{ type: "text", text: "**done**" }, image({ name: "../a/chart.png" })]), {
      token: "env:TEST_FILES_BOT",
      signingSecret: "env:TEST_FILES_SIGNING",
      authorize,
      fetch,
      sendFiles: true,
    });
    await connection.handleVerified({
      type: "event_callback",
      event_id: "Ev1",
      team_id: "T1",
      event: { type: "app_mention", user: "U1", channel: "C1", ts: "1700000000.5", text: "<@UB> draw" },
    });
    await connection.drain();
    await connection.close();
    assert.deepEqual(
      calls.map((call) => call.url),
      [
        "https://slack.com/api/chat.postMessage",
        "https://slack.com/api/files.getUploadURLExternal",
        "https://files.slack.com/upload/v1/abc",
        "https://slack.com/api/files.completeUploadExternal",
      ],
    );
    assert.equal(JSON.parse(calls[0]?.body ?? "").text, "*done*");
    assert.equal(calls[1]?.type, "application/x-www-form-urlencoded");
    assert.equal(calls[1]?.body, `filename=chart.png&length=${PNG.byteLength}`);
    assert.equal(calls[2]?.body, PNG.toString("hex"));
    assert.equal(calls[2]?.auth, null, "the bot token never goes to the upload host");
    assert.deepEqual(JSON.parse(calls[3]?.body ?? ""), {
      files: [{ id: "F1", title: "chart.png" }],
      channel_id: "C1",
      thread_ts: "1700000000.5",
    });
  });

  it("files are off by default, and a reply of files only is sent", async () => {
    const off = await answer([{ type: "text", text: "hi" }, image()]);
    assert.equal(off.replies[0]?.files, undefined);
    assert.equal(off.replies[0]?.text, "hi");
    const none = await answer([image()]);
    assert.match(none.replies[0]?.text ?? "", /without a text answer/);
    const only = await answer([image()], { sendFiles: true });
    assert.equal(only.replies[0]?.kind, "final");
    assert.equal(only.replies[0]?.text, "");
    assert.deepEqual(
      only.replies[0]?.files?.map((entry) => [entry.fileName, entry.mimeType]),
      [["image-1.png", "image/png"]],
    );
  });

  it("files_over_the_cap_are_counted_in_the_text", async () => {
    const big = image({ data: Buffer.alloc(64).toString("base64") });
    const { replies } = await answer([{ type: "text", text: "hi" }, image(), big, image(), image()], {
      sendFiles: true,
      limits: { maxOutboundFileBytes: 16, maxOutboundFiles: 2 },
    });
    assert.equal(replies[0]?.files?.length, 2);
    assert.equal(replies[0]?.text, "hi\n\n[2 files were not sent: too large, too many, or no content.]");
    const { maxOutboundFileBytes, maxOutboundFiles } = (await import("../limits.js")).DEFAULT_CHANNEL_LIMITS;
    assert.deepEqual([maxOutboundFileBytes, maxOutboundFiles], [10 * 1024 * 1024, 4]);
  });

  it("only bytes become files, and text files and names are redacted", () => {
    const limits = { maxOutboundFileBytes: 1_000, maxOutboundFiles: 9 };
    const redact = (text: string) => text.replaceAll("s3cret", "[REDACTED]");
    const collected = collectReplyFiles(
      [
        { type: "image", url: "https://evil.example/x.png" },
        image({ data: "[REDACTED]" }),
        { type: "document", mediaType: "text/plain", name: "s3cret.txt", data: Buffer.from("key=s3cret").toString("base64") },
        { type: "document", mediaType: "bad\r\ntype", name: "..\\..\\a;b\n.bin", data: PNG.toString("base64") },
      ],
      limits,
      redact,
    );
    assert.equal(collected.omitted, 2);
    assert.deepEqual(
      collected.files.map((entry) => [entry.fileName, entry.mimeType]),
      [
        ["_REDACTED_.txt", "text/plain"],
        ["a_b_.bin", "application/octet-stream"],
      ],
    );
    assert.equal(Buffer.from(collected.files[0]?.bytes ?? []).toString("utf8"), "key=[REDACTED]");
  });

  it("a reconciled resend says its files are missing", async () => {
    const { replies, runtime } = await answer([{ type: "text", text: "hi" }, image()], {
      sendFiles: true,
      deliver: () => ({ delivered: false, reason: "down", renderFallbacks: 1 }),
    });
    assert.equal(runtime.diagnostics().renderFallbacks, 1);
    const [open] = (await runtime.listUnresolved({ identity })).items;
    assert.ok(open);
    await runtime.reconcile({ identity, connectionId: "c", operationId: open.operationId, expectedVersion: open.version });
    assert.equal(replies[1]?.files, undefined);
    assert.equal(replies[1]?.text, "hi\n\n[1 file was left out of this resend.]");
  });

  it("slack refuses an upload URL on another host and tells the chat", async () => {
    const posts: unknown[] = [];
    const urls: string[] = [];
    for (const upload of [
      "https://evil.example/u",
      "http://files.slack.com/u",
      "https://files.slack.com.evil.example/u",
      "https://files.slack.com:8443/u",
    ]) {
      const adapter = createSlackAdapter({
        connectionId: "c",
        botToken: async () => "t",
        fetch: (async (input: unknown, init?: RequestInit) => {
          urls.push(String(input));
          if (String(input).endsWith("getUploadURLExternal")) return Response.json({ ok: true, upload_url: upload, file_id: "F" });
          posts.push(JSON.parse(String(init?.body)).text);
          return Response.json({ ok: true, ts: "1700000000.1" });
        }) as typeof globalThis.fetch,
      });
      const result = await adapter.send({ connectionId: "c", externalConversationId: "T1:C1", text: "hi", kind: "final", files: [file()] });
      assert.deepEqual(result, { delivered: true, messageId: "1700000000.1", reason: "files_failed:1" });
    }
    assert.ok(urls.every((url) => url.startsWith("https://slack.com/api/")));
    assert.deepEqual(posts.slice(0, 2), ["hi", "[1 file could not be sent.]"]);
  });

  it("telegram sends photos and documents, and an oversize photo as a document", async () => {
    const sent: Array<[string, string[]]> = [];
    const adapter = createTelegramAdapter({
      connectionId: "c",
      botToken: async () => "t",
      checkpoints: createMemoryCheckpointStore(),
      leases: createMemoryLeaseStore(),
      cursorOwnership: { tenantId: "t" },
      fetch: (async (input: unknown, init?: RequestInit) => {
        const method = String(input).split("/").pop() ?? "";
        const form = init?.body as FormData;
        sent.push([method, [...form.keys()]]);
        const upload = (form.get("photo") ?? form.get("document")) as File;
        if (method === "sendPhoto" && upload.name === "wide.png") return Response.json({ ok: false, error_code: 400 }, { status: 400 });
        return Response.json({ ok: true, result: { message_id: sent.length } });
      }) as typeof globalThis.fetch,
    });
    const result = await adapter.send({
      connectionId: "c",
      externalConversationId: "42",
      threadId: "7",
      text: "",
      kind: "final",
      files: [file(), file({ fileName: "wide.png" }), file({ kind: "document", mimeType: "text/csv", fileName: "a.csv" })],
    });
    assert.deepEqual(result, { delivered: true, messageId: "1" });
    assert.deepEqual(sent, [
      ["sendPhoto", ["chat_id", "message_thread_id", "photo"]],
      ["sendPhoto", ["chat_id", "message_thread_id", "photo"]],
      ["sendDocument", ["chat_id", "message_thread_id", "document"]],
      ["sendDocument", ["chat_id", "message_thread_id", "document"]],
    ]);
  });

  it("discord posts a multipart attachment that can ping no one", async () => {
    let form: FormData | undefined;
    let type: string | null = "unset";
    const adapter = createDiscordAdapter({
      connectionId: "c",
      botToken: async () => "t",
      applicationId: "1",
      fetch: (async (_: unknown, init?: RequestInit) => {
        form = init?.body as FormData;
        type = new Headers(init?.headers).get("content-type");
        return Response.json({ id: "9" });
      }) as typeof globalThis.fetch,
    });
    const reply = { connectionId: "c", externalConversationId: "dm:7", text: "", kind: "final" as const, files: [file()] };
    assert.deepEqual(await adapter.send(reply), { delivered: true, messageId: "9" });
    assert.equal(type, null, "fetch writes the multipart boundary");
    assert.deepEqual(JSON.parse(String(form?.get("payload_json"))), {
      allowed_mentions: { parse: [] },
      attachments: [{ id: 0, filename: "chart.png" }],
    });
    const part = form?.get("files[0]");
    assert.ok(part instanceof Blob);
    assert.deepEqual(Buffer.from(await part.arrayBuffer()), PNG);
  });

  it("nothing landed is a failed delivery", async () => {
    const adapter = createDiscordAdapter({
      connectionId: "c",
      botToken: async () => "t",
      applicationId: "1",
      fetch: (async () => Response.json({}, { status: 403 })) as unknown as typeof globalThis.fetch,
    });
    const reply = { connectionId: "c", externalConversationId: "dm:7", text: "", kind: "final" as const, files: [file()] };
    assert.deepEqual(await adapter.send(reply), { delivered: false, reason: "files_failed:1" });
  });

  it("signal attachments are data URIs with an encoded name", () => {
    assert.equal(
      attachmentUri(file({ fileName: "a b,é.png" })),
      `data:image/png;filename=a%20b%2C%C3%A9.png;base64,${PNG.toString("base64")}`,
    );
  });
});
