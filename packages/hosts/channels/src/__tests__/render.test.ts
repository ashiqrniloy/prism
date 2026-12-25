import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { Duplex } from "node:stream";
import { createDiscordAdapter } from "../discord.js";
import type { ChannelAdapter, ChannelReply, ChannelTextFormat } from "../index.js";
import { createMemoryCheckpointStore, createMemoryLeaseStore } from "../memory-stores.js";
import { type RenderPlatform, render, renderPieces } from "../render.js";
import { createSignalAdapter, SIGNAL_CLI_VERSION } from "../signal.js";
import { createSlackAdapter } from "../slack.js";
import { createTelegramAdapter } from "../telegram.js";

const SIGNAL_CHAT = "11111111-2222-4333-8444-555555555555";

type Sent = Record<string, unknown>;

/** Each adapter on a recording transport; `respond` may replace an HTTP answer. */
async function adapters(format: ChannelTextFormat | undefined, respond?: (body: Sent) => Response | undefined) {
  const sent: Record<string, Sent[]> = { slack: [], telegram: [], discord: [], signal: [] };
  const http = (name: string, answer: (n: number) => unknown) =>
    (async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Sent;
      sent[name]?.push(body);
      return respond?.(body) ?? Response.json(answer(sent[name]?.length ?? 0));
    }) as typeof globalThis.fetch;
  const stores = { checkpoints: createMemoryCheckpointStore(), leases: createMemoryLeaseStore(), cursorOwnership: { tenantId: "t" } };
  const botToken = async () => "token";
  const socket = new (class extends Duplex {
    override _read() {}
    override _write(chunk: Buffer, _: BufferEncoding, done: () => void) {
      const request = JSON.parse(chunk.toString("utf8")) as { id: string; method: string; params: Sent };
      if (request.method === "send") sent.signal?.push(request.params);
      const result = request.method === "send" ? { timestamp: 1 } : 0;
      this.push(`${JSON.stringify({ jsonrpc: "2.0", id: request.id, result })}\n`);
      done();
    }
  })();
  const signal = createSignalAdapter({
    connectionId: "c",
    socketPath: "/run/s.sock",
    account: "+15550001111",
    signalCliVersion: SIGNAL_CLI_VERSION,
    policy: { acceptableUse: "operator_approved", gplDistribution: "operator_approved", termsVersion: "1" },
    connect: () => {
      queueMicrotask(() => socket.emit("connect"));
      return socket as never;
    },
    format,
    ...stores,
  });
  await signal.start(async () => undefined);
  const made: Record<string, readonly [ChannelAdapter, string]> = {
    slack: [
      createSlackAdapter({ connectionId: "c", botToken, format, fetch: http("slack", (n) => ({ ok: true, ts: `1700000000.${n}` })) }),
      "T1:C1",
    ],
    telegram: [
      createTelegramAdapter({
        connectionId: "c",
        botToken,
        format,
        ...stores,
        fetch: http("telegram", (n) => ({ ok: true, result: { message_id: n } })),
      }),
      "42",
    ],
    discord: [
      createDiscordAdapter({ connectionId: "c", botToken, applicationId: "1", format, fetch: http("discord", (n) => ({ id: String(n) })) }),
      "dm:7",
    ],
    signal: [signal, SIGNAL_CHAT],
  };
  const send = async (name: string, text: string, kind: ChannelReply["kind"] = "final") => {
    const [adapter, chat] = made[name] as readonly [ChannelAdapter, string];
    return await adapter.send({ connectionId: "c", externalConversationId: chat, text, kind });
  };
  return { sent, send, stop: () => signal.stop() };
}

describe("plan 270 Task 2: reply rendering", () => {
  it("slack_renders_bold_code_and_links_and_keeps_broadcasts_literal", () => {
    assert.equal(render("slack", "**a** <!channel>"), "*a* &lt;!channel&gt;");
    assert.equal(
      render("slack", "_i_ `x<y` [docs](https://a.b/?p=1&q=a|b) <@U123>"),
      "_i_ `x&lt;y` <https://a.b/?p=1&amp;q=a%7Cb|docs> &lt;@U123&gt;",
    );
    assert.equal(render("slack", "[<!here>](https://a.b)"), "<https://a.b|&lt;!here&gt;>", "a label forms no mention either");
    assert.equal(render("slack", "# Head\n\n- one\n  1. two\n\n> q1\n> **q2**"), "*Head*\n\n• one\n  1. two\n\n>q1\n>*q2*");
    assert.equal(render("slack", "```ts\na < b\n```"), "```\na &lt; b\n```");
    // Slack formats at word boundaries and within one line only.
    assert.equal(render("slack", "日本**語**です"), "日本\u200b*語*\u200bです");
    assert.equal(render("slack", "**a\nb**"), "*a*\n*b*");
  });

  it("telegram_html_escapes_everything_outside_tags", () => {
    assert.equal(render("telegram", "Use `bun test` and **stop**."), "Use <code>bun test</code> and <b>stop</b>.");
    assert.equal(render("telegram", "<b>x</b> & <a href='u'>"), "&lt;b&gt;x&lt;/b&gt; &amp; &lt;a href='u'&gt;");
    assert.equal(render("telegram", '```c"><b>\n</pre>\n```'), '<pre><code class="language-c">&lt;/pre&gt;</code></pre>');
    assert.equal(render("telegram", '[a"b](https://x.y/"onclick=1)'), '<a href="https://x.y/&quot;onclick=1">a"b</a>');
    assert.equal(render("telegram", "> **q**\n> r"), "<blockquote><b>q</b>\nr</blockquote>");
    assert.equal(render("telegram", "**a `c` b**"), "<b>a </b><code>c</code><b> b</b>", "code carries no other style");
  });

  it("telegram_entity_is_reopened_across_chunks", () => {
    const pieces = renderPieces("telegram", `**${"word ".repeat(30)}end**`, 60);
    assert.ok(pieces.length > 2);
    for (const piece of pieces) {
      assert.match(piece.text, /^<b>[^<]*<\/b>$/);
      assert.ok(piece.plain.length <= 60);
    }
    const code = renderPieces("telegram", `\`\`\`js\n${"line();\n".repeat(30)}\`\`\``, 60);
    assert.ok(code.length > 2);
    for (const piece of code) assert.match(piece.text, /^<pre><code class="language-js">(?:line\(\);\n?)+<\/code><\/pre>$/);
    // A block that fits a message is never cut.
    const kept = renderPieces("telegram", `${"intro ".repeat(8)}\n\n\`\`\`\n${"x\n".repeat(20)}\`\`\``, 60);
    assert.equal(kept.filter((piece) => piece.text.includes("<pre>")).length, 1);
  });

  it("javascript_link_renders_as_text", () => {
    for (const url of ["javascript:alert(1)", "data:text/html,x", "slack://open", "JaVaScRiPt:x", "//evil.example"]) {
      for (const platform of ["slack", "telegram", "signal"] as const) assert.equal(render(platform, `[x](${url})`), `[x](${url})`);
    }
    assert.equal(render("telegram", "[m](mailto:a@b.c)"), '<a href="mailto:a@b.c">m</a>');
    assert.equal(render("slack", "<javascript:x>"), "&lt;javascript:x&gt;");
  });

  it("signal_text_styles_use_utf16_offsets", () => {
    const [piece] = renderPieces("signal", "😀 **bold** _i_ `c` [docs](https://a.b)", 2_000);
    assert.equal(piece?.text, "😀 bold i c docs (https://a.b)");
    assert.deepEqual(piece?.styles, ["3:4:BOLD", "8:1:ITALIC", "10:1:MONOSPACE"]);
    // Offsets start again in every message.
    const pieces = renderPieces("signal", `${"a".repeat(30)}\n\n**b**`, 32);
    assert.deepEqual(
      pieces.map((entry) => [entry.text, entry.styles]),
      [
        ["a".repeat(30), []],
        ["b", ["0:1:BOLD"]],
      ],
    );
  });

  it("leaves unmatched and escaped markers as written", () => {
    for (const text of ["2 * 3 * 4", "snake_case_name", "a ** b", "`open", "[x] (y)", "![", "\\", "****", "a[1](b)"]) {
      assert.equal(render("telegram", text), text);
    }
    assert.equal(render("telegram", "\\*a\\*"), "*a*");
    assert.equal(render("telegram", "*foo**bar*"), "<i>foo**bar</i>");
    assert.equal(render("telegram", "***a** b*"), "<b><i>a</i></b><i> b</i>");
  });

  it("every piece fits its limit and hostile input stays fast", () => {
    const hostile = ["*a ", "**a* ", "[x](", "[", "<", "```a``b`", "```\na\n```\n", "_a*b", "> ", "[&&](https://a.b/&&&) ", "**a\nb** "];
    for (const unit of hostile) {
      const text = unit.repeat(Math.floor(64_000 / unit.length));
      for (const platform of ["slack", "telegram", "signal", "teams", "google-chat"] as RenderPlatform[]) {
        const started = performance.now();
        const pieces = renderPieces(platform, text, 2_000);
        // Linear work takes about 0.1 s; a quadratic pass over 64 KB takes minutes.
        assert.ok(performance.now() - started < 10_000, `${platform} ${JSON.stringify(unit)}`);
        for (const piece of pieces)
          assert.ok(
            (platform === "slack" || platform === "teams" || platform === "google-chat" ? piece.text : piece.plain).length <= 2_000,
            `${platform} ${unit}`,
          );
      }
    }
  });

  it("final replies are rendered and notices are not", async () => {
    const harness = await adapters(undefined);
    try {
      for (const name of ["slack", "telegram", "discord", "signal"]) {
        assert.equal((await harness.send(name, "**a** `my_tool`")).delivered, true);
        assert.equal((await harness.send(name, "**a** `my_tool`", "notice")).delivered, true);
      }
      const { slack, telegram, discord, signal } = harness.sent;
      assert.deepEqual(
        slack?.map((body) => body.text),
        ["*a* `my_tool`", "**a** `my_tool`"],
      );
      assert.deepEqual(telegram, [
        { chat_id: "42", text: "<b>a</b> <code>my_tool</code>", parse_mode: "HTML" },
        { chat_id: "42", text: "**a** `my_tool`" },
      ]);
      assert.deepEqual(
        discord?.map((body) => body.content),
        ["**a** `my_tool`", "**a** `my_tool`"],
      );
      assert.deepEqual(signal, [
        { recipient: [SIGNAL_CHAT], message: "a my_tool", textStyle: ["0:1:BOLD", "2:7:MONOSPACE"] },
        { recipient: [SIGNAL_CHAT], message: "**a** `my_tool`" },
      ]);
    } finally {
      await harness.stop();
    }
  });

  it("plain_format_is_byte_identical_to_today", async () => {
    const harness = await adapters("plain");
    const text = "# T\n\n**a** <!channel> & [x](https://a.b)\n\n```ts\nlet a;\n```\n";
    try {
      for (const name of ["slack", "telegram", "discord", "signal"]) await harness.send(name, text);
      // Recorded from the adapters before Task 2.
      assert.deepEqual(harness.sent, {
        slack: [
          {
            channel: "C1",
            text: "# T\n\n**a** &lt;!channel&gt; &amp; [x](https://a.b)\n\n```ts\nlet a;\n```\n",
            unfurl_links: false,
            unfurl_media: false,
          },
        ],
        telegram: [{ chat_id: "42", text }],
        discord: [{ content: text, allowed_mentions: { parse: [] }, flags: 4 }],
        signal: [{ recipient: [SIGNAL_CHAT], message: text }],
      });
    } finally {
      await harness.stop();
    }
    assert.throws(() => createSlackAdapter({ connectionId: "c", botToken: async () => "t", format: "html" as never }), /format must be/);
  });

  it("telegram_parse_error_falls_back_to_plain_once", async () => {
    const refusal = () =>
      Response.json({ ok: false, error_code: 400, description: "Bad Request: can't parse entities: secret text" }, { status: 400 });
    const harness = await adapters(undefined, (body) => (body.parse_mode === "HTML" ? refusal() : undefined));
    const refused = await adapters(undefined, refusal);
    try {
      const result = await harness.send("telegram", "**a** b");
      assert.deepEqual(result, { delivered: true, messageId: "2", renderFallbacks: 1 });
      assert.deepEqual(
        harness.sent.telegram?.map((body) => [body.text, body.parse_mode]),
        [
          ["<b>a</b> b", "HTML"],
          ["a b", undefined],
        ],
      );
      // The plain resend is tried once; its own refusal settles the reply.
      assert.deepEqual(await refused.send("telegram", "**a**"), { delivered: false, reason: "telegram_api_error" });
      assert.equal(refused.sent.telegram?.length, 2);
    } finally {
      await harness.stop();
      await refused.stop();
    }
  });
});
