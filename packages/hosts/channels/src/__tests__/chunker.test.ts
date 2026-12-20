// Plan 263 Task 10: the one code-point- and fence-aware chunker every adapter uses.

import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { chunkText } from "../adapter-kit.js";
import { chunkDiscordText } from "../discord.js";
import { chunkSlackText } from "../slack.js";

/** A small deterministic PRNG (mulberry32), so a failing case reproduces from its seed. */
function prng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const WORDS = ["alpha", "beta", "γάμμα", "delta", "😀", "👩‍💻", "x", "longerwordwithoutspaces", "𝔘𝔫𝔦𝔠𝔬𝔡𝔢", "<&>"];

function words(random: () => number, count: number): string {
  return Array.from({ length: count }, () => WORDS[Math.floor(random() * WORDS.length)]).join(" ");
}

/** Prose paragraphs, lines and closed ```ts fences of random sizes (no backtick appears in prose). */
function document(random: () => number): string {
  const blocks: string[] = [];
  const count = 1 + Math.floor(random() * 6);
  for (let index = 0; index < count; index += 1) {
    if (random() < 0.4) {
      const lines = Array.from({ length: 1 + Math.floor(random() * 12) }, () => `  ${words(random, 1 + Math.floor(random() * 8))}`);
      blocks.push(`\`\`\`ts\n${lines.join("\n")}\n\`\`\``);
    } else {
      const lines = Array.from({ length: 1 + Math.floor(random() * 4) }, () => words(random, 1 + Math.floor(random() * 20)));
      blocks.push(lines.join("\n"));
    }
  }
  return blocks.join("\n\n");
}

/** Every fence a chunk opens, it closes. */
function fencesBalanced(chunk: string): boolean {
  let open = false;
  for (const line of chunk.split("\n")) if (/^`{3,}/.test(line)) open = !open;
  return !open;
}

function splitsCodePoint(chunk: string): boolean {
  const first = chunk.charCodeAt(0);
  const last = chunk.charCodeAt(chunk.length - 1);
  return (first >= 0xdc00 && first <= 0xdfff) || (last >= 0xd800 && last <= 0xdbff);
}

/** The text with fence markers and newlines removed: what a split may add or move, never lose. */
function content(text: string): string {
  return text.replace(/```ts|```/g, "").replace(/\n/g, "");
}

describe("plan 263 Task 10 chunker", () => {
  it("chunker_never_splits_a_code_fence_or_code_point", () => {
    for (let seed = 1; seed <= 400; seed += 1) {
      const random = prng(seed);
      const text = document(random);
      const maxChars = 40 + Math.floor(random() * 260);
      const chunks = chunkText(text, { maxChars });
      const context = `seed ${seed}, maxChars ${maxChars}`;
      assert.ok(chunks.length > 0, context);
      for (const chunk of chunks) {
        assert.ok(chunk.length <= maxChars, `${context}: a chunk of ${chunk.length} code units`);
        assert.ok(!splitsCodePoint(chunk), `${context}: a split surrogate pair`);
        assert.ok(fencesBalanced(chunk), `${context}: an unclosed fence in ${JSON.stringify(chunk)}`);
      }
      assert.equal(content(chunks.join("")), content(text), `${context}: content changed`);
    }
  });

  it("a fenced block that fits one chunk moves whole to the next chunk", () => {
    const code = "```ts\nconst a = 1;\nconst b = 2;\n```";
    const text = `${"intro ".repeat(8).trim()}\n\n${code}\n\nafter`;
    const chunks = chunkText(text, { maxChars: 60 });
    assert.ok(
      chunks.some((chunk) => chunk.includes(code)),
      `the block stays whole: ${JSON.stringify(chunks)}`,
    );
    assert.equal(chunks.join(""), text, "nothing is added when every block fits");
  });

  it("a fenced block larger than the limit is closed and reopened with its opener line", () => {
    const body = Array.from({ length: 30 }, (_, index) => `line ${index}`).join("\n");
    const chunks = chunkText(`\`\`\`ts\n${body}\n\`\`\``, { maxChars: 60 });
    assert.ok(chunks.length > 1);
    for (const chunk of chunks) {
      assert.ok(chunk.startsWith("```ts\n"), `each chunk reopens the fence: ${JSON.stringify(chunk)}`);
      assert.ok(chunk.endsWith("```"), `each chunk closes the fence: ${JSON.stringify(chunk)}`);
      assert.ok(chunk.length <= 60);
    }
  });

  it("prefers a paragraph break, then a line break, then a space", () => {
    assert.deepEqual(chunkText("aaaa bbbb\ncccc\n\ndddd", { maxChars: 16 }), ["aaaa bbbb\ncccc\n\n", "dddd"]);
    assert.deepEqual(chunkText("aaaa bbbb\ncccc\n\ndddd", { maxChars: 15 }), ["aaaa bbbb\ncccc", "\n\ndddd"]);
    assert.deepEqual(chunkText("aaaa bbbb\ncccc dddd", { maxChars: 15 }), ["aaaa bbbb\n", "cccc dddd"]);
    assert.deepEqual(chunkText("aaaa bbbb cccc dddd", { maxChars: 12 }), ["aaaa bbbb ", "cccc dddd"]);
  });

  it("a run without a break is cut on a code-point boundary", () => {
    const chunks = chunkText("😀".repeat(5), { maxChars: 3 });
    assert.deepEqual(chunks, ["😀", "😀", "😀", "😀", "😀"]);
  });

  it("maxBytes bounds UTF-8 bytes as well as code units", () => {
    for (const chunk of chunkText("é".repeat(50), { maxChars: 100, maxBytes: 10 })) {
      assert.ok(Buffer.byteLength(chunk, "utf8") <= 10);
    }
  });

  it("Slack counts the escaped text and never splits an entity", () => {
    const chunks = chunkSlackText("<".repeat(10), 9);
    assert.deepEqual(chunks, ["&lt;&lt;", "&lt;&lt;", "&lt;&lt;", "&lt;&lt;", "&lt;&lt;"]);
  });

  it("Discord keeps its 2,000-character default", () => {
    assert.equal(chunkDiscordText("x".repeat(4_001)).length, 3);
    assert.ok(chunkDiscordText("x ".repeat(3_000)).every((chunk) => chunk.length <= 2_000));
  });
});
