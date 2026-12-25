import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { UNTRUSTED_EXTERNAL_TRUST } from "@arnilo/prism";
import { providerDone, providerToolCall, toolCallContent } from "@arnilo/prism/testing";
import { withLedgerLine } from "../check.js";
import { sourcesIn, viaOf } from "../ledger.js";
import { fetchCall, fetchTool, researchAgent, searchCall, searchTool, textTurn, verify, writeTool } from "./helpers.js";

describe("research ledger", () => {
  it("ledger_records_every_fetched_source", async () => {
    const run = await researchAgent({
      tools: [fetchTool()],
      script: [
        [
          fetchCall("c1", "https://a.test/one"),
          fetchCall("c2", "https://b.test/two"),
          fetchCall("c3", "https://a.test/one"),
          providerDone(),
        ],
        textTurn("done"),
      ],
    });
    try {
      const result = await run.session.run("fetch");
      const text = JSON.stringify(result.messages);
      assert.equal(text.match(/ledger: S1/g)?.length, 1);
      assert.equal(text.match(/ledger: S2/g)?.length, 1);
      assert.equal((await verify(run)).ledgerSize, 2);
    } finally {
      await run.dispose();
    }
  });

  it("ledger_line_reaches_model_for_untrusted_result", () => {
    // An untrusted result reaches the model as text (the kernel envelope), so the ledger line rides
    // the text and no longer has to be copied into `value`.
    const wrapped = withLedgerLine(
      {
        toolCallId: "c1",
        name: "web_fetch",
        value: { url: "https://a.test/one", markdown: "page" },
        content: [{ type: "text", text: "page body" }],
        metadata: { trust: UNTRUSTED_EXTERNAL_TRUST },
      },
      "ledger: S1 — https://a.test/one (web:firecrawl:1)",
    );
    assert.equal((wrapped.value as { ledger?: unknown }).ledger, undefined);
    const text = wrapped.content?.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n") ?? "";
    assert.match(text, /ledger: S1/);
    assert.match(text, /page body/, "the original text is kept ahead of the ledger line");

    // Trusted results keep the copy in `value`, because their text is dropped when a value is set.
    const trusted = withLedgerLine(
      { toolCallId: "c2", name: "web_fetch", value: { url: "https://a.test/two" } },
      "ledger: S2 — https://a.test/two",
    );
    assert.equal((trusted.value as { ledger?: string }).ledger, "ledger: S2 — https://a.test/two");
  });

  it("ledger_ignores_unlisted_tools", async () => {
    const run = await researchAgent({
      tools: [writeTool()],
      script: [[providerToolCall(toolCallContent("w1", "write", { path: "a" })), providerDone()], textTurn("done")],
    });
    try {
      const result = await run.session.run("write");
      assert.equal(JSON.stringify(result.messages).includes("ledger:"), false);
      assert.equal((await verify(run)).ledgerSize, 0);
    } finally {
      await run.dispose();
    }
  });

  it("cite_unknown_source_is_an_error_result", async () => {
    const run = await researchAgent({
      tools: [fetchTool()],
      script: [[providerToolCall(toolCallContent("cite-1", "cite", { id: "S9" })), providerDone()], textTurn("done")],
    });
    try {
      const result = await run.session.run("cite");
      const text = JSON.stringify(result.messages);
      assert.match(text, /unknown_source/);
      assert.equal(text.includes("[[cite:S9]]"), false);
    } finally {
      await run.dispose();
    }
  });

  it("ledger_strips_credentials_from_urls", async () => {
    const secret = "SECRET";
    const run = await researchAgent({
      tools: [fetchTool()],
      script: [[fetchCall("c1", `https://u:p@x.test/a?token=${secret}&q=1`), providerDone()], textTurn("done")],
    });
    try {
      await run.session.run("fetch");
      const state = JSON.stringify((await run.store.list("s")).filter((entry) => entry.kind === "package_state"));
      const inspect = JSON.stringify(await run.agent.inspect());
      const packageEvents = JSON.stringify(run.events.filter((event) => event.type === "package.event"));
      assert.equal(state.includes(secret), false);
      assert.equal(state.includes("u:p@"), false);
      assert.match(state, /https:\/\/x\.test\/a\?q=1/);
      assert.equal(inspect.includes(secret), false);
      assert.equal(packageEvents.includes(secret), false);
    } finally {
      await run.dispose();
    }
  });

  it("unlisted_source_tool_is_noted_once", async () => {
    const run = await researchAgent({
      config: { sourceTools: ["missing_tool"] },
      script: [textTurn("done")],
    });
    try {
      await run.session.run("note");
      const notes = (await run.agent.inspect()).statusNotes.filter((note) => note.level === "info" && note.package !== "kernel");
      assert.equal(notes.length, 1);
      assert.match(notes[0]?.message ?? "", /missing_tool/);
    } finally {
      await run.dispose();
    }
  });

  it("ledger_cap_notes_once", async () => {
    const run = await researchAgent({
      config: { sourceTools: ["web_fetch"], maxSources: 1 },
      tools: [fetchTool()],
      script: [
        [
          fetchCall("c1", "https://a.test/one"),
          fetchCall("c2", "https://b.test/two"),
          fetchCall("c3", "https://c.test/three"),
          providerDone(),
        ],
        textTurn("done"),
      ],
    });
    try {
      await run.session.run("fetch");
      const notes = (await run.agent.inspect()).statusNotes.filter((note) => note.level === "warn");
      assert.equal(notes.length, 1);
      assert.match(notes[0]?.message ?? "", /maxSources/);
      assert.equal((await verify(run)).ledgerSize, 1);
    } finally {
      await run.dispose();
    }
  });

  it("search_hit_marked_in_ledger_line", async () => {
    const run = await researchAgent({
      config: { sourceTools: ["web_search", "web_fetch"] },
      tools: [searchTool(), fetchTool()],
      script: [[searchCall("q1", "one"), fetchCall("c2", "https://b.test/two"), providerDone()], textTurn("done")],
    });
    try {
      const result = await run.session.run("search");
      const text = JSON.stringify(result.messages);
      assert.match(text, /ledger: S1 \(search result\)/);
      assert.match(text, /ledger: S2(?! \(search result\))/);
      const state = JSON.stringify((await run.store.list("s")).filter((entry) => entry.kind === "package_state"));
      assert.match(state, /"id":"S1"[^}]*"via":"search"/);
      assert.match(state, /"id":"S2"[^}]*"via":"fetch"/);
    } finally {
      await run.dispose();
    }
  });

  it("pages_of_a_batch_fetch_and_a_crawl_are_sources", () => {
    const batch = sourcesIn(
      "web_fetch",
      {
        items: [
          { url: "https://a.test/old", finalUrl: "https://a.test/new", title: "A" },
          { url: "https://b.test/x", error: { code: "ERR_PRISM_WEB_REQUEST", message: "failed" } },
          { url: "https://c.test/y?token=secret" },
        ],
      },
      ["token"],
    );
    assert.deepEqual(
      batch.map((hit) => hit.url),
      ["https://a.test/new", "https://c.test/y"],
    );
    const crawl = sourcesIn("web_crawl", { url: "https://d.test/", pages: [{ url: "https://d.test/one", title: "One" }], skipped: [] }, []);
    assert.deepEqual(crawl, [{ key: "https://d.test/one", url: "https://d.test/one", title: "One" }]);
    // An excerpt is not a read page: `requireFetched` still wants a fetch.
    assert.equal(viaOf("web_crawl"), "search");
    assert.equal(viaOf("web_fetch"), "fetch");
  });
});
