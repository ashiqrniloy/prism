import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import type { AgentEvent, LoopStrategy } from "@arnilo/prism";
import { providerDone, providerToolCall, toolCallContent } from "@arnilo/prism/testing";
import { fetchCall, fetchTool, researchAgent, searchCall, searchTool, textTurn, verify } from "./helpers.js";

describe("research citation check", () => {
  it("run_end_passes_when_all_citations_resolve", async () => {
    const run = await researchAgent({
      tools: [fetchTool()],
      script: [[fetchCall("c1", "https://a.test/one"), providerDone()], textTurn("Claim [[cite:S1]].")],
    });
    try {
      await run.session.run("report");
      assert.equal(run.turns(), 2);
      assert.deepEqual(await verify(run), { verdict: "passed", unresolved: [], ledgerSize: 1 });
      assert.equal(
        run.events.some((event) => event.type === "package.event" && event.name === "research.citations.unresolved"),
        false,
      );
    } finally {
      await run.dispose();
    }
  });

  it("run_end_repairs_once_then_fails", async () => {
    const run = await researchAgent({
      script: [textTurn("Claim [[cite:S9]].")],
    });
    try {
      const events: AgentEvent[] = [];
      const pump = (async () => {
        for await (const event of run.session.subscribe()) events.push(event);
      })();
      const result = await run.session.run("report");
      await pump;
      assert.equal(run.turns(), 2);
      const verdict = await verify(run);
      assert.equal(verdict.verdict, "failed");
      assert.deepEqual(verdict.unresolved, ["S9"]);
      const unresolved = events.filter((event) => event.type === "package.event" && event.name === "research.citations.unresolved");
      assert.equal(unresolved.length, 1);
      assert.match(JSON.stringify(result.messages), /Unresolved citations: S9/);
    } finally {
      await run.dispose();
    }
  });

  it("run_end_check_on_custom_loop", async () => {
    const loop: LoopStrategy = {
      name: "custom-research",
      async run(controller) {
        await controller.turn();
        await controller.end();
      },
    };
    const run = await researchAgent({
      config: { sourceTools: ["web_fetch"], maxRepairs: 0 },
      loop,
      script: [textTurn("Claim [[cite:S9]].")],
    });
    try {
      await run.session.run("report");
      assert.deepEqual(await verify(run), { verdict: "failed", unresolved: ["S9"], ledgerSize: 0 });
    } finally {
      await run.dispose();
    }
  });

  it("repairs_are_counted_per_run", async () => {
    // maxRepairs 1: run 1 spends its repair and passes; run 2 in the same session gets its own repair.
    const run = await researchAgent({
      config: { sourceTools: ["web_fetch"], maxRepairs: 1 },
      script: [textTurn("Claim [[cite:S9]]."), textTurn("Fixed."), textTurn("Claim [[cite:S8]]."), textTurn("Fixed again.")],
    });
    try {
      await run.session.run("first");
      assert.equal(run.turns(), 2);
      assert.equal((await verify(run)).verdict, "passed");
      const second = await run.session.run("second");
      assert.equal(run.turns(), 4, "run 2 gets one repair turn");
      assert.match(JSON.stringify(second.messages), /Unresolved citations: S8/);
      assert.deepEqual(await verify(run), { verdict: "passed", unresolved: [], ledgerSize: 0 });
    } finally {
      await run.dispose();
    }
  });

  it("continuations_share_one_repair_budget", async () => {
    // Two repairs for the run, even though each repair is a continuation of the same run.
    const run = await researchAgent({
      config: { sourceTools: ["web_fetch"], maxRepairs: 2 },
      limits: { maxContinuations: 5 },
      script: [textTurn("[[cite:S9]]"), textTurn("[[cite:S9]]"), textTurn("[[cite:S9]]"), textTurn("[[cite:S9]]"), textTurn("[[cite:S9]]")],
    });
    try {
      await run.session.run("report");
      assert.equal(run.turns(), 3);
      assert.deepEqual(await verify(run), { verdict: "failed", unresolved: ["S9"], ledgerSize: 0 });
    } finally {
      await run.dispose();
    }
  });

  it("require_fetched_rejects_search_only_citation", async () => {
    const run = await researchAgent({
      config: { sourceTools: ["web_search", "web_fetch"], maxRepairs: 0, requireFetched: true },
      tools: [searchTool(), fetchTool()],
      script: [[searchCall("q1", "one"), providerDone()], textTurn("Claim [[cite:S1]].")],
    });
    try {
      await run.session.run("report");
      assert.deepEqual(await verify(run), { verdict: "failed", unresolved: ["S1"], ledgerSize: 1 });
    } finally {
      await run.dispose();
    }
  });

  it("require_fetched_cite_refuses_search_only_source", async () => {
    const run = await researchAgent({
      config: { sourceTools: ["web_search"], maxRepairs: 0, requireFetched: true },
      tools: [searchTool()],
      script: [
        [searchCall("q1", "one"), providerDone()],
        [providerToolCall(toolCallContent("cite-1", "cite", { id: "S1" })), providerDone()],
        textTurn("done"),
      ],
    });
    try {
      const text = JSON.stringify((await run.session.run("cite")).messages);
      assert.match(text, /unfetched_source/);
      assert.equal(text.includes("[[cite:S1]]"), false);
    } finally {
      await run.dispose();
    }
  });

  it("require_fetched_accepts_search_hit_after_fetch", async () => {
    const run = await researchAgent({
      config: { sourceTools: ["web_search", "web_fetch"], maxRepairs: 0, requireFetched: true },
      tools: [searchTool(), fetchTool()],
      script: [
        [searchCall("q1", "one"), providerDone()],
        [fetchCall("c1", "https://a.test/one"), providerDone()],
        textTurn("Claim [[cite:S1]]."),
      ],
    });
    try {
      const result = await run.session.run("report");
      assert.deepEqual(await verify(run), { verdict: "passed", unresolved: [], ledgerSize: 1 });
      // The fetch reuses S1 and says so, without the search mark.
      assert.match(JSON.stringify(result.messages), /ledger: S1(?! \(search result\))/);
    } finally {
      await run.dispose();
    }
  });

  it("search_hit_citable_by_default", async () => {
    const run = await researchAgent({
      config: { sourceTools: ["web_search"], maxRepairs: 0 },
      tools: [searchTool()],
      script: [[searchCall("q1", "one"), providerDone()], textTurn("Claim [[cite:S1]].")],
    });
    try {
      await run.session.run("report");
      assert.equal((await verify(run)).verdict, "passed");
    } finally {
      await run.dispose();
    }
  });
});
