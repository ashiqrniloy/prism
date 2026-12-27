import { afterEach, describe, it } from "bun:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  askEveryTool,
  createAgent,
  createMemorySessionStore,
  createSecretRedactor,
  type JsonObject,
  providerDone,
  providerTextDelta,
  toolCallContent,
} from "@arnilo/prism";
import { providerPackage } from "@arnilo/prism/provider-kit";
import { createAgUiHandler } from "../index.js";
import { mountPrismChat, type PrismChatOptions } from "../widget/index.js";
import { parseMarkdown } from "../widget/markdown.js";
import { StubDocument, StubNode } from "./widget-dom.js";

const g = globalThis as { fetch?: typeof fetch };
const realFetch = g.fetch;
afterEach(() => {
  g.fetch = realFetch;
});

interface Sent {
  readonly url: string;
  readonly headers: Headers;
  readonly body: Record<string, unknown>;
}

/** Answers the widget's requests in-process and records them; nothing reaches a network. */
function serve(answer: (request: Request, index: number) => Response | Promise<Response>): Sent[] {
  const sent: Sent[] = [];
  g.fetch = (async (url: string, init: RequestInit) => {
    sent.push({ url, headers: new Headers(init.headers), body: JSON.parse(String(init.body)) as Record<string, unknown> });
    return await answer(new Request(new URL(url, "https://page.test"), init), sent.length - 1);
  }) as unknown as typeof fetch;
  return sent;
}

const frame = (event: Record<string, unknown>) => `data: ${JSON.stringify(event)}\n\n`;
const start = { type: "RUN_STARTED", threadId: "t", runId: "r" };
const finish = { type: "RUN_FINISHED", threadId: "t", runId: "r", outcome: { type: "success" } };
const text = (delta: string, messageId = "m1") => ({ type: "TEXT_MESSAGE_CONTENT", messageId, delta });
const stream = (...events: Record<string, unknown>[]) => new Response(events.map(frame).join(""));

function mount(options: Partial<PrismChatOptions> = {}) {
  const doc = new StubDocument();
  const host = new StubNode("div", doc);
  const chat = mountPrismChat(host as unknown as HTMLElement, { endpoint: "/agent", ...options });
  const button = (label: string) => host.all((node) => node.tag === "button" && node.text === label)[0];
  const status = () => host.byClass("status")[0]?.text ?? "";
  return {
    doc,
    host,
    chat,
    button,
    status,
    assistant: () => host.byClass("message").filter((node) => node.attrs.get("data-role") === "assistant"),
    say(message: string) {
      (host.byClass("input")[0] as StubNode).value = message;
      button("Send")?.click();
    },
    /** Resolves when the current request has ended. */
    async settled() {
      await until(() => status() !== "Working…");
    },
  };
}

/** Lets pending work run until `done`; no timer length to tune. */
async function until(done: () => boolean): Promise<void> {
  for (const end = Date.now() + 10_000; Date.now() < end; ) {
    if (done()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.fail("condition was not reached");
}

/** A response whose chunks the test sends one by one. */
function manual() {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({
    start(value) {
      controller = value;
    },
  });
  const push = (chunk: string) => controller.enqueue(new TextEncoder().encode(chunk));
  return { response: new Response(body), push, end: () => controller.close() };
}

async function gatedHandler(args: JsonObject, limits: { askPreviewChars?: number } = {}, calls = 1) {
  const executed: JsonObject[] = [];
  let turn = 0;
  const agent = await createAgent({
    id: "widget-agent",
    model: { provider: "mock", model: "mock" },
    slots: { store: createMemorySessionStore() },
    ceilings: limits,
    packages: [
      providerPackage("test-provider", [
        {
          id: "mock",
          async *generate() {
            turn += 1;
            if (turn === 1) {
              yield providerTextDelta("Let me publish.");
              for (let n = 1; n <= calls; n += 1) {
                yield { type: "tool_call" as const, call: toolCallContent(`call-${n}`, "publish_draft", args) };
              }
            } else yield providerTextDelta(turn === 2 ? "Published." : "You are welcome.");
            yield providerDone();
          },
        },
      ]),
    ],
    hooks: askEveryTool(),
    tools: {
      add: [
        {
          name: "publish_draft",
          parameters: { type: "object" },
          execute: (input: JsonObject, context: { toolCallId: string }) => {
            executed.push(input);
            return { toolCallId: context.toolCallId, name: "publish_draft", value: "published" };
          },
        },
      ],
    },
  });
  const handler = createAgUiHandler(agent, {
    authorize: ({ request }) => request.headers.get("authorization") === "Bearer page-token" && { ownership: { userId: "u1" } },
    redactor: createSecretRedactor(["s3cret-value"]),
  });
  return { handler, executed };
}

describe("AG-UI chat widget", () => {
  it("model_text_with_html_renders_as_text", async () => {
    const attack = '<img src=x onerror="alert(1)"><script>alert(2)</script>';
    serve(() => stream(start, text(attack), finish));
    const page = mount();
    page.say("<b>hi</b>");
    await page.settled();
    assert.deepEqual(
      page.assistant().map((node) => node.text),
      [attack],
    );
    assert.equal(page.host.byClass("message")[0]?.text, "<b>hi</b>");
    assert.ok(page.doc.created.every((node) => !["img", "script", "b", "style"].includes(node.tag)));
    // A strict `style-src` refuses inline styles, so the look comes from one constructed sheet.
    assert.ok(page.doc.created.every((node) => !node.attrs.has("style")));
    assert.equal(page.doc.adoptedStyleSheets.length, 1);
    page.chat.dispose();
    assert.equal(page.host.children.length, 0);
    assert.equal(page.doc.adoptedStyleSheets.length, 0);
  });

  it("streaming_deltas_append_to_one_message", async () => {
    const { response, push, end } = manual();
    serve(() => response);
    const page = mount();
    page.say("hello");
    push(frame(start) + frame(text("**Hel")));
    await until(() => page.assistant()[0]?.text === "**Hel");
    // A frame may be cut anywhere by the network.
    const second = frame(text("lo** there"));
    push(second.slice(0, 20));
    push(second.slice(20));
    await until(() => page.assistant()[0]?.text === "Hello there");
    assert.equal(page.assistant().length, 1);
    assert.equal(page.assistant()[0]?.all((node) => node.tag === "strong")[0]?.text, "Hello");
    assert.equal(page.status(), "Working…");
    push(frame(finish));
    end();
    await page.settled();
    assert.equal(page.status(), "");
    assert.equal(page.button("Send")?.disabled, false);
  });

  it("approval_interrupt_shows_arguments_and_resumes", async () => {
    const { handler, executed } = await gatedHandler({ title: "Draft", token: "s3cret-value" });
    let tokens = 0;
    const sent = serve((request) => handler(request));
    const page = mount({
      getToken: () => {
        tokens += 1;
        return "page-token";
      },
    });
    page.say("publish it");
    await page.settled();
    const [card] = page.host.byClass("approval");
    assert.match(card?.text ?? "", /Approval required: publish_draft/);
    assert.equal(card?.byClass("arguments")[0]?.text, '{\n  "title": "Draft",\n  "token": "[REDACTED]"\n}');
    assert.equal(page.button("Send")?.disabled, true);
    assert.deepEqual(executed, []);
    page.button("Allow once")?.click();
    await page.settled();
    // The stored call was redacted when the run suspended, so what runs is what the card showed.
    assert.deepEqual(executed, [{ title: "Draft", token: "[REDACTED]" }]);
    // The reply of the resumed run is a message of its own.
    assert.deepEqual(
      page.assistant().map((node) => node.text),
      ["Let me publish.", "Published."],
    );
    assert.equal(page.button("Allow once"), undefined);
    page.say("thanks");
    await page.settled();
    assert.equal(page.assistant().at(-1)?.text, "You are welcome.");
    assert.equal(tokens, 3);
    assert.ok(sent.every(({ headers }) => headers.get("authorization") === "Bearer page-token"));
    assert.equal(new Set(sent.map(({ body }) => body.threadId)).size, 1);
    await handler.close();
  });

  it("oversized_arguments_offer_no_allow_button", async () => {
    const { handler, executed } = await gatedHandler({ text: "x".repeat(200) }, { askPreviewChars: 100 });
    serve((request) => handler(request));
    const page = mount({ getToken: () => "page-token" });
    page.say("publish it");
    await page.settled();
    assert.equal(page.button("Allow once"), undefined);
    assert.equal(page.host.byClass("arguments").length, 0);
    assert.match(page.host.byClass("approval")[0]?.text ?? "", /publish_draft.*can only deny/);
    page.button("Deny")?.click();
    await page.settled();
    assert.deepEqual(executed, []);
    // The agent answers a denial like any tool result, and the chat goes on.
    assert.equal(page.assistant().at(-1)?.text, "Published.");
    assert.equal(page.status(), "");
    await handler.close();
  });

  it("a_mixed_answer_shows_the_reply_of_the_run", async () => {
    const { handler, executed } = await gatedHandler({ title: "Draft" }, {}, 2);
    serve((request) => handler(request));
    const page = mount({ getToken: () => "page-token" });
    page.say("publish both");
    await page.settled();
    page.button("Allow once")?.click();
    page.host
      .byClass("approval")[1]
      ?.all((node) => node.text === "Deny" && node.tag === "button")[0]
      ?.click();
    await page.settled();
    assert.equal(executed.length, 1);
    assert.equal(page.assistant().at(-1)?.text, "Published.");
    assert.equal(page.status(), "");
    await handler.close();
  });

  it("a_refused_message_is_not_lost", async () => {
    const answers = [
      () => Response.json({ error: { message: "Thread has a request in progress" } }, { status: 409 }),
      () => Promise.reject(new TypeError("offline")),
    ];
    for (const answer of answers) {
      serve(answer);
      const page = mount();
      const box = page.host.byClass("input")[0] as StubNode;
      page.say("important");
      await until(() => box.value === "important");
      assert.equal(page.host.byClass("message").length, 0);
      // The box already holds the next text: that one stays, and the refused message says so.
      page.say("second");
      box.value = "typed meanwhile";
      await page.settled();
      await until(() => page.host.byClass("message").length === 1 && page.host.byClass("note").length === 1);
      assert.equal(page.host.byClass("message")[0]?.text, "secondNot sent");
      assert.equal(box.value, "typed meanwhile");
    }
  });

  it("many_small_chunks_repaint_rarely_and_keep_finished_paragraphs", async () => {
    const { response, push, end } = manual();
    serve(() => response);
    const page = mount();
    page.say("write");
    push(frame(start) + frame(text("**One**\n\nTwo")));
    await until(() => page.assistant()[0]?.text === "One\n\nTwo");
    const message = page.assistant()[0] as StubNode;
    const [first] = message.children;
    const nodes = page.doc.created.length;
    for (let index = 0; index < 500; index += 1) {
      push(frame(text(" *x*")));
      await new Promise((resolve) => setImmediate(resolve));
    }
    const list = page.host.byClass("messages")[0];
    assert.equal(list?.attrs.get("aria-busy"), "true");
    push(frame(finish));
    end();
    await page.settled();
    assert.equal(message.text, `One\n\nTwo${" x".repeat(500)}`);
    assert.equal(message.children[0], first);
    assert.equal(list?.attrs.get("aria-busy"), "false");
    // One repaint for each chunk would make 125,000 elements.
    assert.ok(page.doc.created.length - nodes < 40_000, `${page.doc.created.length - nodes} elements`);
  });

  it("a_reply_painted_in_pieces_equals_the_whole", async () => {
    const reply = [
      "# Title",
      "Some **bold** text",
      "```ts\nconst a = 1;\n\n# not a heading\n\nconst b = 2;\n```",
      "after",
      "> quoted\n> ```\n> code",
      "- one\n- two",
      "~~~\nlast\n\nopen",
    ].join("\n\n");
    const tree = (node: StubNode): unknown => [node.tag, node.children.length > 0 ? node.children.map(tree) : node.text];
    /** Neighbouring text nodes look like one. */
    const joined = (nodes: readonly StubNode[]) => {
      const out: unknown[] = [];
      for (const node of nodes) {
        const last = out.at(-1);
        if (node.tag === "#text" && typeof last === "string") out[out.length - 1] = last + node.text;
        else out.push(node.tag === "#text" ? node.text : tree(node));
      }
      return out;
    };
    const paint = async (parts: readonly string[]) => {
      const { response, push, end } = manual();
      serve(() => response);
      const page = mount();
      page.say("write");
      push(frame(start));
      let sent = "";
      for (const part of parts) {
        push(frame(text(part)));
        sent += part;
        const plain = parseMarkdown(sent, false)
          .map((run) => run.text)
          .join("")
          .replaceAll("\n", "");
        await until(() => page.assistant()[0]?.text.replaceAll("\n", "") === plain);
      }
      push(frame(finish));
      end();
      await page.settled();
      return joined(page.assistant()[0]?.children ?? []);
    };
    const whole = await paint([reply]);
    assert.equal(JSON.stringify(whole).split('"pre"').length - 1, 3);
    assert.deepEqual(await paint(reply.match(/[\s\S]{1,9}/g) ?? []), whole);
  });

  it("a_retried_attempt_leaves_no_partial_text", async () => {
    let attempts = 0;
    const agent = await createAgent({
      id: "retry-agent",
      model: { provider: "mock", model: "mock" },
      slots: { store: createMemorySessionStore() },
      packages: [
        providerPackage("test-provider", [
          {
            id: "mock",
            async *generate() {
              attempts += 1;
              yield providerTextDelta(attempts === 1 ? "Hello wor" : "Hello world.");
              if (attempts === 1) throw Object.assign(new Error("overloaded"), { failureClass: "transient" });
              yield providerDone();
            },
          },
        ]),
      ],
    });
    const handler = createAgUiHandler(agent, { authorize: () => ({ ownership: { userId: "u1" } }) });
    serve((request) => handler(request));
    const page = mount();
    page.say("hello");
    await page.settled();
    assert.equal(attempts, 2);
    assert.deepEqual(
      page.assistant().map((node) => node.text),
      ["Hello world."],
    );
    await handler.close();
  });

  it("approvals_wait_for_the_end_of_the_stream", async () => {
    const { response, push, end } = manual();
    const interrupts = [{ id: "i", reason: "r", metadata: { kind: "tool_approval", toolName: "t", arguments: "{}" } }];
    serve(() => response);
    const page = mount();
    page.say("go");
    push(frame(start) + frame(text("Asking.")) + frame({ ...finish, outcome: { type: "interrupt", interrupts } }));
    await until(() => page.assistant()[0]?.text === "Asking.");
    assert.equal(page.button("Allow once"), undefined);
    assert.equal(page.status(), "Working…");
    end();
    await page.settled();
    assert.equal(page.status(), "Waiting for your decision.");
    assert.ok(page.button("Allow once"));
  });

  it("stop_ends_a_token_lookup_that_never_answers", async () => {
    const sent = serve(() => stream(start, finish));
    const page = mount({ getToken: () => new Promise(() => undefined) });
    page.say("hello");
    page.button("Stop")?.click();
    await page.settled();
    assert.equal(page.status(), "Stopped.");
    assert.equal(page.button("Send")?.disabled, false);
    assert.equal(sent.length, 0);
  });

  it("dispose_leaves_a_later_chat_alone", () => {
    const doc = new StubDocument();
    const host = new StubNode("div", doc);
    const first = mountPrismChat(host as unknown as HTMLElement, { endpoint: "/agent" });
    const second = mountPrismChat(host as unknown as HTMLElement, { endpoint: "/agent" });
    first.dispose();
    assert.equal(host.byClass("root").length, 1);
    assert.equal(doc.adoptedStyleSheets.length, 1);
    second.dispose();
    assert.equal(host.children.length, 0);
  });

  it("allow_needs_a_readable_tool_approval", async () => {
    const base = { id: "i", reason: "r", metadata: { kind: "tool_approval", toolName: "t", arguments: "{}" } };
    const cases: [Record<string, unknown>, boolean][] = [
      [{}, true],
      [{ kind: "elicitation" }, false],
      [{ toolName: "safe\u202Etool" }, false],
      [{ toolName: undefined }, false],
      [{ arguments: undefined }, false],
    ];
    for (const [metadata, allowed] of cases) {
      const interrupts = [{ ...base, metadata: { ...base.metadata, ...metadata } }];
      serve(() => stream(start, { ...finish, outcome: { type: "interrupt", interrupts } }));
      const page = mount();
      page.say("go");
      await page.settled();
      assert.equal(page.button("Allow once") !== undefined, allowed, JSON.stringify(metadata));
      assert.ok(page.button("Deny"));
    }
  });

  it("held_call_offers_check_again_instead_of_allow", async () => {
    const metadata = { kind: "tool_approval", toolName: "t", arguments: "{}", heldBy: ["@acme/quorum", "bad\u202Ename"] };
    const interrupts = [{ id: "i", reason: "needs two leads", metadata }];
    serve(() => stream(start, { ...finish, outcome: { type: "interrupt", interrupts } }));
    const page = mount();
    page.say("go");
    await page.settled();
    assert.equal(page.button("Allow once"), undefined);
    assert.ok(page.button("Check again"));
    assert.ok(page.button("Deny"));
    assert.ok(page.host.byClass("note").some((node) => node.text === "Held by @acme/quorum. Checking again does not release it."));
  });

  it("two_approvals_are_answered_together_and_a_busy_server_keeps_them", async () => {
    const metadata = { kind: "tool_approval", toolName: "t", arguments: "{}" };
    const interrupts = ["a", "b"].map((id) => ({ id, reason: "r", metadata }));
    const sent = serve((_, index) => {
      if (index === 0) return stream(start, { ...finish, outcome: { type: "interrupt", interrupts } });
      if (index === 1) return Response.json({ error: { message: "Thread has a request in progress" } }, { status: 409 });
      return stream(start, text("done"), finish);
    });
    const page = mount();
    page.say("go");
    await page.settled();
    page.button("Allow once")?.click();
    assert.equal(page.status(), "Waiting for your decision.");
    page.button("Deny")?.click();
    assert.equal(page.status(), "Working…");
    await page.settled();
    assert.equal(page.status(), "Thread has a request in progress");
    assert.equal(page.host.byClass("approval").length, 2);
    assert.equal(page.button("Send")?.disabled, true);
    for (const _ of interrupts) page.button("Allow once")?.click();
    await until(() => page.assistant().length === 1);
    assert.deepEqual(
      sent.slice(1).map(({ body }) => (body.resume as { payload: { outcome: string } }[]).map(({ payload }) => payload.outcome)),
      [
        ["allow_once", "reject_once"],
        ["allow_once", "allow_once"],
      ],
    );
    assert.deepEqual(sent.at(-1)?.body.resume, [
      { interruptId: "a", status: "resolved", payload: { outcome: "allow_once" } },
      { interruptId: "b", status: "resolved", payload: { outcome: "allow_once" } },
    ]);
  });

  it("javascript_link_is_not_clickable", async () => {
    serve(() =>
      stream(
        start,
        text("[bad](javascript:alert(1)) [data](data:text/html,x) [ok](https://example.test/a) <mailto:a@example.test>"),
        finish,
      ),
    );
    const page = mount();
    page.say("links");
    await page.settled();
    const links = page.host.all((node) => node.tag === "a");
    assert.deepEqual(
      links.map((node) => node.attrs.get("href")),
      ["https://example.test/a", "mailto:a@example.test"],
    );
    assert.ok(links.every((node) => node.attrs.get("rel") === "noopener noreferrer"));
    assert.match(page.assistant()[0]?.text ?? "", /javascript:alert\(1\)/);
  });

  it("a2ui_surface_is_painted_in_the_list", async () => {
    const ops = [
      { version: "v0.9", createSurface: { surfaceId: "s1", catalogId: "c" } },
      {
        version: "v0.9",
        updateComponents: {
          surfaceId: "s1",
          components: [
            { id: "root", component: "Column", children: ["title", "go"] },
            { id: "title", component: "Text", text: "Painted" },
            { id: "go", component: "Button", label: "Go", actionName: "go" },
          ],
        },
      },
    ];
    serve(() =>
      stream(
        start,
        { type: "ACTIVITY_SNAPSHOT", messageId: "a", activityType: "a2ui-surface", content: { a2ui_operations: ops }, replace: true },
        text("after"),
        finish,
      ),
    );
    const actions: unknown[] = [];
    const page = mount({ onAction: (action) => actions.push(action) });
    page.say("paint");
    await until(() => page.button("Go") !== undefined);
    assert.match(page.host.byClass("messages")[0]?.text ?? "", /Painted.*after/);
    page.button("Go")?.click();
    assert.deepEqual(actions, [{ type: "a2ui-action", surfaceId: "s1", actionName: "go" }]);
  });

  it("failures_show_a_status_without_the_token", async () => {
    const cases: [() => Response | Promise<Response>, string][] = [
      [() => new Response(null, { status: 403 }), "You do not have access to this chat."],
      [() => new Response("<html>", { status: 502 }), "The request failed (502)."],
      [() => Promise.reject(new TypeError("bad header Bearer page-token")), "The connection failed."],
      [() => stream(start, text("half")), "The answer was cut off."],
      [() => stream(start, { type: "RUN_ERROR", message: "limit" }), "The agent stopped: limit"],
    ];
    for (const [answer, expected] of cases) {
      serve(answer);
      const page = mount({ getToken: () => "page-token" });
      page.say("go");
      await page.settled();
      assert.equal(page.status(), expected);
      assert.equal(page.button("Send")?.disabled, false);
      assert.ok(!page.host.text.includes("page-token"));
    }
  });

  it("widget_bundle_stays_under_30_kib", () => {
    const entry = fileURLToPath(new URL("../widget/index.ts", import.meta.url));
    const built = spawnSync(process.execPath, ["build", entry, "--target=browser", "--format=esm", "--minify"], {
      encoding: "utf8",
      timeout: 60_000,
    });
    assert.equal(built.status, 0, built.stderr);
    const bytes = Buffer.byteLength(built.stdout, "utf8");
    assert.ok(bytes < 30 * 1024, `${bytes} bytes`);
    // Nothing a browser lacks, no HTML parsing, no storage, no schema library.
    assert.doesNotMatch(built.stdout, /\bBuffer\b|\bprocess\.|innerHTML|insertAdjacentHTML|localStorage|sessionStorage|\bZod|from"node:/);
    assert.doesNotMatch(built.stdout, /(?:^|[;}])import[\s{"]/);
  });
});
