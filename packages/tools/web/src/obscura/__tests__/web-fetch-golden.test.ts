import { test } from "bun:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { createEgressPolicy } from "@arnilo/prism/net";
import { createFetchCache, resolveFetchCache } from "../../cache.js";
import type { PromptFetch } from "../../types.js";
import { createObscuraWebTools } from "../web.js";
import { fakeObscuraCliPath } from "./fake-cli.js";

/**
 * `obscura_web_fetch_is_unchanged` (plan 264 Task 13): Obscura's `web_fetch` is the shared
 * `createWebTools` tool over an Obscura fetch adapter. Name, schema, description and result shape
 * stay as they were before the merge, pinned in `fixtures/web-fetch-golden.json`.
 */
const GOLDEN = new URL("./fixtures/web-fetch-golden.json", import.meta.url);

const prompt: PromptFetch = {
  answer: async (page, question) => ({ answer: `${question} -> ${page.url}`, inputChars: page.markdown.length, sourceTruncated: false }),
};

function webFetch(variant: "plain" | "configured") {
  const tools = createObscuraWebTools({
    command: process.execPath,
    argsBefore: [fakeObscuraCliPath()],
    limits: { timeoutMs: 5000 },
    resolver: async () => [{ address: "93.184.216.34", family: 4 }],
    ...(variant === "configured"
      ? {
          egress: createEgressPolicy({ allow: ["example.com"] }),
          cache: createFetchCache(resolveFetchCache({ ttlSeconds: 60 })),
          prompt,
          maxFetchChars: 5000,
        }
      : {}),
  }).tools;
  const tool = tools.find((candidate) => candidate.name === "web_fetch");
  assert.ok(tool);
  return tool;
}

/** The two times are the only fields that change between runs. */
function stable(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value, (key, field) => (key === "retrievedAt" || key === "at" ? "<time>" : field)));
}

async function snapshot() {
  const out: Record<string, unknown> = {};
  for (const variant of ["plain", "configured"] as const) {
    const tool = webFetch(variant);
    const context = { sessionId: "s", runId: "r", toolCallId: "c1" };
    const slice = await tool.execute({ url: "https://example.com/doc", max_chars: 20 }, context);
    out[variant] = {
      definition: stable({ ...tool, execute: undefined }),
      slice: stable({ ...slice }),
      ...(variant === "configured"
        ? { answer: stable({ ...(await tool.execute({ url: "https://example.com/doc", prompt: "what?" }, context)) }) }
        : {}),
    };
  }
  return out;
}

test("obscura_web_fetch_is_unchanged", async () => {
  const actual = await snapshot();
  if (process.env.PRISM_UPDATE_GOLDEN === "1") writeFileSync(GOLDEN, `${JSON.stringify(actual, null, 2)}\n`);
  assert.deepEqual(actual, JSON.parse(readFileSync(GOLDEN, "utf8")));
});
