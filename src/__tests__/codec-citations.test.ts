/** Citations on assistant text: streamed after the text they support, kept by the merge rule, replayed to their provider. */
import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { mergeContentBlocks } from "../agent-session/coalesce.js";
import { type ContentBlock, createSecretRedactor, type ServerToolContent, type TextContent } from "../index.js";
import { anthropicMessagesEvents, openAIResponsesEvents } from "../provider-kit/index.js";
import {
  assistant,
  contentOf,
  decode,
  encode,
  messagesStream,
  NOTE,
  requestOf,
  runAgent,
  SEARCH_CALL,
  SEARCH_CITATION,
  SEARCH_RESULT,
  sse,
  user,
  wireProvider,
} from "./server-tool-fixtures.js";

const readable = { url: "https://example.com/shannon", title: "Shannon", quote: "born April 30, 1916" };
const fold = (blocks: readonly ContentBlock[]) =>
  blocks.reduce<ContentBlock | undefined>((last, next) => (last ? mergeContentBlocks(last, next) : next), undefined);
const cited = [
  { type: "text", text: "A" },
  { type: "text", text: "B", citations: [SEARCH_CITATION] },
  { type: "text", text: "C" },
];
const wire = { ...readable, provider: "alpha", wire: SEARCH_CITATION };
const search: ServerToolContent[] = [
  { type: "server_tool", id: "srvtoolu_1", name: "web_search", status: "running", provider: "alpha", wire: SEARCH_CALL },
  { type: "server_tool", id: "srvtoolu_1", name: "web_search", status: "completed", provider: "alpha", wire: SEARCH_RESULT },
];

describe("citations", () => {
  it("messages_citations_delta_attaches_citations_to_text", async () => {
    const { provider, bodies } = wireProvider("alpha", "messages", [messagesStream([SEARCH_CALL, SEARCH_RESULT, ...cited])]);
    const { events, messages } = await runAgent(provider, {}, ["go", "again"]);
    assert.deepEqual(messages[1]!.content[2], { type: "text", text: "ABC", citations: [{ ...wire, start: 1, end: 2 }] });
    // The stored text is one block; the wire gets its cited part back as a block of its own.
    assert.deepEqual(bodies[1]!.messages[1].content, [SEARCH_CALL, SEARCH_RESULT, ...cited]);
    const deltas = events.flatMap((event) => (event.type === "message.delta" && event.content.type === "text" ? [event.content] : []));
    const { wire: _wire, ...shown } = wire;
    assert.ok(!JSON.stringify(events).includes("IDX=="));
    // A lagging subscriber may have had deltas merged: folding what it got gives the same block.
    assert.deepEqual(fold(deltas.slice(0, deltas.length / 2 || 1)) ?? fold(deltas), {
      type: "text",
      text: "ABC",
      citations: [{ ...shown, start: 1, end: 2 }],
    });
  });

  it("a_citation_arrives_as_its_own_delta_with_offsets_before_it", async () => {
    const blocks = contentOf(
      await decode(anthropicMessagesEvents(sse(messagesStream([{ type: "text", text: "rose 4%", citations: [SEARCH_CITATION] }])))),
    );
    assert.deepEqual(blocks, [
      { type: "text", text: "rose 4%" },
      { type: "text", text: "", citations: [{ ...readable, wire: SEARCH_CITATION, start: -7, end: 0 }] },
    ]);
  });

  it("citations_of_another_provider_or_a_document_are_not_replayed", async () => {
    const block: TextContent = { type: "text", text: "ABC", citations: [{ ...wire, start: 1, end: 2 }] };
    const history = [user("q"), assistant(block), user("n")];
    for (const other of [
      await encode("messages", requestOf(history, "beta")),
      await encode("chat", requestOf(history)),
      await encode("responses", requestOf(history)),
    ]) {
      assert.ok(!JSON.stringify(other).includes("IDX=="));
      assert.ok(JSON.stringify(other).includes("ABC"));
    }
    const document = {
      type: "char_location",
      cited_text: "x",
      document_index: 0,
      document_title: "Report",
      start_char_index: 900,
      end_char_index: 910,
    };
    const { provider, bodies } = wireProvider("alpha", "messages", [messagesStream([{ type: "text", text: "B", citations: [document] }])]);
    const { messages } = await runAgent(provider, {}, ["go", "again"]);
    assert.deepEqual((messages[1]!.content[0] as TextContent).citations, [{ source: "Report", quote: "x", start: 0, end: 1 }]);
    assert.deepEqual(bodies[1]!.messages[1].content, [{ type: "text", text: "B" }]);
  });

  it("text_loses_its_citations_when_a_search_of_the_same_message_is_not_replayed", async () => {
    const lone = {
      type: "server_tool",
      id: "srvtoolu_1",
      name: "web_search",
      status: "completed",
      provider: "alpha",
      wire: SEARCH_RESULT,
    } as const;
    const block: TextContent = { type: "text", text: "ABC", citations: [{ ...wire, start: 1, end: 2 }] };
    const body = await encode("messages", requestOf([user("q"), assistant(lone, block), user("n")]));
    assert.deepEqual(body.messages[1].content, [{ type: "text", text: `${NOTE}\nABC` }]);
  });

  it("spans_that_overlap_or_do_not_fit_are_dropped_and_blank_text_is_not_sent_alone", async () => {
    const at = (start: number, end: number) => ({ ...wire, start, end });
    const encodeText = async (text: string, citations: TextContent["citations"]) =>
      (
        await encode("messages", requestOf([user("q"), assistant(...search, { type: "text", text, citations }), user("n")]))
      ).messages[1].content.slice(search.length);
    assert.deepEqual(await encodeText("ABCDEF", [at(1, 3), at(1, 3), at(2, 4), at(5, 99), at(-2, 1)]), [
      { type: "text", text: "A" },
      { type: "text", text: "BC", citations: [SEARCH_CITATION, SEARCH_CITATION] },
      { type: "text", text: "DEF" },
    ]);
    assert.deepEqual(await encodeText(" AB CD", [at(1, 3), at(4, 6)]), [
      { type: "text", text: " AB ", citations: [SEARCH_CITATION] },
      { type: "text", text: "CD", citations: [SEARCH_CITATION] },
    ]);
    const [first] = await encodeText("A\u{1f600}B", [at(0, 2)]);
    assert.deepEqual(first, { type: "text", text: "A\u{1f600}B" }, "a span never cuts a character in two");
  });

  it("a_citation_is_replayed_only_while_the_request_holds_its_search_result", async () => {
    const block: TextContent = { type: "text", text: "ABC", citations: [{ ...wire, start: 1, end: 2 }] };
    const sent = async (...history: Parameters<typeof requestOf>[0]) =>
      JSON.stringify(await encode("messages", requestOf([user("q"), ...history, user("n")])));
    assert.ok((await sent(assistant(...search, { type: "text", text: "found" }), user("more"), assistant(block))).includes("IDX=="));
    const compacted = await sent(assistant(block));
    assert.ok(!compacted.includes("IDX==") && compacted.includes("ABC"));
  });

  it("citations_are_removed_when_redaction_or_a_handler_changes_the_text", async () => {
    const secret = "SECRETKEY12345678901";
    const streams = [
      messagesStream([
        SEARCH_CALL,
        SEARCH_RESULT,
        { type: "text", text: `Token ${secret} leaked. ` },
        { type: "text", text: "Born \u{1f600}\u{1f600} in 1916", citations: [SEARCH_CITATION] },
      ]),
      messagesStream([{ type: "text", text: "ok" }]),
    ];
    const textOf = (messages: Awaited<ReturnType<typeof runAgent>>["messages"]) => messages[1]!.content.at(-1) as TextContent;
    const kept = wireProvider("alpha", "messages", streams);
    assert.equal(textOf((await runAgent(kept.provider)).messages).citations?.length, 1);

    const redacted = wireProvider("alpha", "messages", streams);
    const run = await runAgent(redacted.provider, { redactor: createSecretRedactor([secret]) }, ["go", "more"]);
    assert.ok(!textOf(run.messages).text.includes(secret));
    assert.equal(textOf(run.messages).citations, undefined);
    assert.ok(!JSON.stringify(redacted.bodies[1]).includes("IDX=="));
    assert.doesNotMatch(JSON.stringify(redacted.bodies[1]), /\\ud[89a-f]/i, "no lone surrogate");

    const rewritten = wireProvider("alpha", "messages", streams);
    const { messages } = await runAgent(rewritten.provider, {
      hooks: (hooks) =>
        void hooks.on("model.response", (response) => ({
          ...response,
          content: response.content.map((entry) => (entry.type === "text" ? { ...entry, text: entry.text.slice(6) } : entry)),
        })),
    });
    assert.ok(textOf(messages).text.startsWith("SECRET"));
    assert.equal(textOf(messages).citations, undefined);

    const copied = wireProvider("alpha", "messages", streams);
    const copy = await runAgent(copied.provider, {
      hooks: (hooks) =>
        void hooks.on("model.response", (response) => ({
          ...response,
          content: structuredClone(response.content).map((entry) =>
            entry.type === "text" ? { ...entry, text: entry.text.slice(6) } : entry,
          ),
        })),
    });
    assert.equal(textOf(copy.messages).citations, undefined, "a handler that works on a copy changed the text too");
  });

  it("citations_are_bounded_per_block_and_per_entry", async () => {
    const long = { ...SEARCH_CITATION, cited_text: "q".repeat(5_000) };
    const bigIndex = { ...SEARCH_CITATION, encrypted_index: "i".repeat(5_000) };
    const hopeless = { ...SEARCH_CITATION, url: `https://example.com/${"u".repeat(5_000)}` };
    const first = contentOf(
      await decode(anthropicMessagesEvents(sse(messagesStream([{ type: "text", text: "B", citations: [long, bigIndex, hopeless] }])))),
    );
    const kept = (first[1] as TextContent).citations!;
    assert.equal(kept.length, 2);
    assert.ok(kept.every((entry) => JSON.stringify(entry).length <= 2_100 && entry.wire === undefined));
    assert.equal(kept[1]!.quote, readable.quote);
    const many = { type: "text", text: "B", citations: Array.from({ length: 40 }, () => SEARCH_CITATION) };
    const { provider } = wireProvider("alpha", "messages", [messagesStream([many, many])]);
    const { messages } = await runAgent(provider);
    assert.equal((messages[1]!.content[0] as TextContent).citations!.length, 32);
  });

  it("responses_annotations_become_citations_of_the_part_they_index", async () => {
    const part = { output_index: 0, content_index: 0 };
    const annotation = (value: object) => ({ type: "response.output_text.annotation.added", ...part, annotation: value });
    const events = await decode(
      openAIResponsesEvents(
        sse([
          { type: "response.output_text.delta", ...part, delta: "Revenue " },
          { type: "response.output_text.delta", ...part, delta: "rose 4%." },
          annotation({ type: "url_citation", start_index: 8, end_index: 15, url: "https://example.com/r", title: "Report" }),
          annotation({ type: "file_citation", file_id: "file_1", filename: "r.pdf", index: 3 }),
          { type: "response.output_text.done", ...part, text: "Revenue rose 4%." },
          { type: "response.output_item.done", output_index: 0, item: { type: "message" } },
          { type: "response.completed", response: { status: "completed" } },
        ]),
      ),
    );
    assert.deepEqual(fold(contentOf(events)), {
      type: "text",
      text: "Revenue rose 4%.",
      citations: [{ url: "https://example.com/r", title: "Report", start: 8, end: 15 }, { source: "r.pdf" }],
    });
  });

  it("text_without_citations_merges_to_the_same_block_as_before", () => {
    assert.deepEqual(Object.keys(mergeContentBlocks({ type: "text", text: "a" }, { type: "text", text: "b", citations: [] })!), [
      "type",
      "text",
    ]);
  });
});
