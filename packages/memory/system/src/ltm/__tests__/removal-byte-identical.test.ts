/**
 * Plan 210 Task 7: the byte-identical-preset test. Every inert removal (and the removal of a never-set option) must leave the
 * `conversational` and `coding` presets' provider requests and tool schemas exactly as they were. The golden hashes in
 * `fixtures/removal-byte-identical.json` were taken from the tree before the first removal; a removal that changes a byte fails here.
 * Run with `PRISM_UPDATE_REMOVAL_GOLDEN=1` only to record the golden for a measured removal (a behaviour change the plan records).
 */
import { afterEach, describe, it } from "bun:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createAgent, type ProviderEvent, type ProviderRequest } from "@arnilo/prism";
import { mockProvider, providerDone, providerTextDelta, providerToolCall, toolCallContent } from "@arnilo/prism/testing";
import memorySystem from "../../index.js";

const GOLDEN = join(dirname(fileURLToPath(import.meta.url)), "fixtures/removal-byte-identical.json");
const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop() as string, { recursive: true, force: true });
});

const sha = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

/**
 * Keep every provider-visible field and nothing the harness stamps per run: the temp root, the project identity from
 * the clone's git remote or directory (`projects/<slug>--<id8>` and the standing-rules label), calendar dates, UUIDs,
 * and the random note ids (12 hex digits, and their 8-digit file-name prefixes), which are renumbered by first
 * appearance, and the directory's file order.
 */
function normalize(value: unknown, root: string): string {
  const text = JSON.stringify(value)
    .split(root)
    .join("<root>")
    .replace(/projects\/[a-z0-9-]+--[0-9a-f]{8}/g, "projects/<project>")
    .replace(/\(project [a-z0-9-]+\)/g, "(project <project>)")
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "<uuid>")
    .replace(/\d{4}-\d{2}-\d{2}(T[\d:.]+Z)?/g, "<date>")
    // The directory block lists files in filesystem order, which ties on equal mtimes; compare it as a set.
    .replace(/Files: ([^"\\]+)/g, (_all, list: string) => `Files: ${list.split(", ").sort().join(", ")}`);
  const ids = new Map<string, number>();
  for (const [id] of text.matchAll(/(?<![0-9a-f])[0-9a-f]{12}(?![0-9a-f])/g)) if (!ids.has(id)) ids.set(id, ids.size);
  const slug = (short: string) => [...ids].find(([id]) => id.startsWith(short))?.[1];
  const normalized = text
    .replace(/(?<![0-9a-f])[0-9a-f]{12}(?![0-9a-f])/g, (id) => `<id${ids.get(id)}>`)
    .replace(/(?<=--)[0-9a-f]{8}(?=\.md)/g, (short) => `<id${slug(short) ?? "?"}>`);
  // The directory and rules blocks report `tokens = ceil(content.length / 4)`; the project placeholder changes the
  // content length, so derive their metadata from the normalized content too (the provider sees the content only).
  const parsed = JSON.parse(normalized);
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    if (node === null || typeof node !== "object") return;
    const record = node as Record<string, unknown>;
    const metadata = record.metadata;
    const meta =
      metadata !== null && typeof metadata === "object" && !Array.isArray(metadata)
        ? (metadata as Record<string, unknown>)
        : undefined;
    if (
      (meta?.source === "fabric-directory" || meta?.source === "fabric-rules") &&
      typeof meta.tokens === "number"
    ) {
      let contentLength: number | undefined;
      if (typeof record.content === "string") contentLength = record.content.length;
      else if (Array.isArray(record.content)) {
        const title = meta.source === "fabric-directory" ? "Long-term memory" : "Standing rules";
        const part = record.content.find(
          (item): item is { type: string; text: string } =>
            item !== null &&
            typeof item === "object" &&
            (item as { type?: unknown }).type === "text" &&
            typeof (item as { text?: unknown }).text === "string",
        );
        if (part !== undefined)
          contentLength = part.text.startsWith(`${title}:\n`) ? part.text.length - title.length - 2 : part.text.length;
      }
      if (contentLength !== undefined) meta.tokens = Math.ceil(contentLength / 4);
    }
    for (const item of Object.values(record)) visit(item);
  };
  visit(parsed);
  return JSON.stringify(parsed);
}

async function replay(
  preset: "conversational" | "coding",
): Promise<{ requests: number; request: string[]; tools: string[]; context: string[]; messages: string[] }> {
  const root = await mkdtemp(join(tmpdir(), "prism-removal-"));
  dirs.push(root);
  const requests: ProviderRequest[] = [];
  const script: (readonly ProviderEvent[])[] = [
    [
      providerToolCall(toolCallContent("c1", "memory.insert", { kind: "fact", text: "canary rollouts go first on staging deploys" })),
      providerDone(),
    ],
    [providerTextDelta("noted"), providerDone()],
    [providerToolCall(toolCallContent("c2", "memory.recall", { query: "canary rollouts" })), providerDone()],
    [providerTextDelta("recalled"), providerDone()],
    [providerTextDelta("quiet one"), providerDone()],
    [providerTextDelta("quiet two"), providerDone()],
    // A third session writes near-duplicate and same-subject facts, then recalls them: this reaches the near-duplicate
    // link, the grouping marker and the keyword/date enrichment that the plan 210 removals touch.
    [
      providerToolCall(toolCallContent("e1", "memory.insert", { kind: "fact", text: "the deploy window is tuesday afternoon" })),
      providerDone(),
    ],
    [
      providerToolCall(toolCallContent("e2", "memory.insert", { kind: "fact", text: "the deploy window is thursday morning" })),
      providerDone(),
    ],
    [
      providerToolCall(toolCallContent("e3", "memory.insert", { kind: "fact", text: "canary rollouts go first on staging deploys today" })),
      providerDone(),
    ],
    [providerToolCall(toolCallContent("e4", "memory.recall", { query: "deploy window" })), providerDone()],
    [providerToolCall(toolCallContent("e5", "memory.recall", { query: "canary rollouts first" })), providerDone()],
    [providerTextDelta("done"), providerDone()],
  ];
  const agent = await createAgent({
    model: { provider: "mock", model: "main" },
    packages: [
      mockProvider(script, { onRequest: (request) => requests.push(request) }),
      memorySystem({ ltm: { preset, tools: { root } } }),
    ],
  });
  try {
    const session = await agent.session({ id: `removal-${preset}`, create: true });
    await session.run("remember that canary rollouts go first");
    await session.run("what do we do first on a deploy?");
    await session.run("thanks");
    await session.close();
    const next = await agent.session({ id: `removal-${preset}-next`, create: true });
    await next.run("remind me about deploys");
    await next.close();
    const writes = await agent.session({ id: `removal-${preset}-writes`, create: true });
    await writes.run("note the deploy facts");
    await writes.close();
  } finally {
    await agent.dispose();
  }
  const each = (pick: (request: ProviderRequest) => unknown) => requests.map((request) => sha(normalize(pick(request), root)));
  return {
    requests: requests.length,
    request: each((request) => ({ messages: request.messages, context: request.context, tools: request.tools })),
    tools: each((request) => request.tools ?? []),
    context: each((request) => request.context ?? []),
    messages: each((request) => request.messages),
  };
}

/** One replay per process, shared by the plan 210 golden check and the plan 216 Task 5 move check. */
let replayed: Promise<{ conversational: Awaited<ReturnType<typeof replay>>; coding: Awaited<ReturnType<typeof replay>> }> | undefined;
const replayBoth = () => {
  replayed ??= (async () => ({ conversational: await replay("conversational"), coding: await replay("coding") }))();
  return replayed;
};

describe("removals leave the shipped presets byte-identical (plan 210 Task 7)", () => {
  it("removal_leaves_preset_provider_requests_and_tool_schemas_byte_identical", async () => {
    const actual = await replayBoth();
    if (process.env.PRISM_UPDATE_REMOVAL_GOLDEN === "1") {
      await writeFile(GOLDEN, `${JSON.stringify(actual, null, 2)}\n`);
      return;
    }
    const golden = JSON.parse(await readFile(GOLDEN, "utf8"));
    assert.deepEqual(actual.conversational.tools, golden.conversational.tools, "conversational tool schemas changed");
    assert.deepEqual(actual.coding.tools, golden.coding.tools, "coding tool schemas changed");
    assert.deepEqual(actual.conversational.context, golden.conversational.context, "conversational context blocks changed");
    assert.deepEqual(actual.coding.context, golden.coding.context, "coding context blocks changed");
    assert.deepEqual(actual, golden, "provider requests changed");
  });
});

describe("the fabric moved into the memory system as ltm (plan 216 Task 5)", () => {
  it("ltm_presets_provider_requests_byte_identical_to_210_slimmed_product", async () => {
    // The replay lists `memorySystem({ ltm: { preset, tools } })`: the session tiers ride along, off, so the presets'
    // requests must still equal plan 210's slimmed product as re-pinned by plan 216 Task 3 (the golden, unchanged here).
    if (process.env.PRISM_UPDATE_REMOVAL_GOLDEN === "1") return;
    const actual = await replayBoth();
    const golden = JSON.parse(await readFile(GOLDEN, "utf8"));
    assert.equal(actual.conversational.requests, golden.conversational.requests);
    assert.deepEqual(actual, golden, "the move changed a provider request");
  });
});

describe("working memory, the episode view and episode merge left long-term memory (plan 216 Task 7)", () => {
  it("presets_byte_identical_after_removal", async () => {
    // The removal changes only the tool schemas (no `block` target, no `working` recall kind, the descriptions that named
    // them) and the tool catalogue derived from them; the golden was re-pinned for that. The context blocks must stay the
    // Task 3 golden's, byte for byte: this digest was taken from the golden before the removal.
    if (process.env.PRISM_UPDATE_REMOVAL_GOLDEN === "1") return;
    const actual = await replayBoth();
    const context = createHash("sha256")
      .update(JSON.stringify({ conversational: actual.conversational.context, coding: actual.coding.context }))
      .digest("hex");
    assert.equal(context, "eb7bed9866bac3d88861aed22b8cceed650a391f44b8d7ddc20abdf5b358e1a7", "context blocks changed");
    const golden = JSON.parse(await readFile(GOLDEN, "utf8"));
    assert.deepEqual(actual, golden, "provider requests changed after the plan 216 Task 7 re-pin");
  });
});

describe("the preset golden is independent of the clone (plan 278 Task 10)", () => {
  it("goldens_do_not_depend_on_the_clone", async () => {
    const base = await mkdtemp(join(tmpdir(), "prism-removal-clone-"));
    dirs.push(base);
    const clone = join(base, "prism-clone-renamed");
    await mkdir(join(clone, ".git"), { recursive: true });
    await writeFile(join(clone, ".git", "HEAD"), "ref: refs/heads/main\n");
    await writeFile(
      join(clone, ".git", "config"),
      '[core]\n\trepositoryformatversion = 0\n[remote "origin"]\n\turl = https://github.com/Other/prism-renamed.git\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n',
    );
    const previous = process.cwd();
    try {
      process.chdir(clone);
      const actual = { conversational: await replay("conversational"), coding: await replay("coding") };
      const golden = JSON.parse(await readFile(GOLDEN, "utf8"));
      assert.deepEqual(actual, golden, "the golden differs in a clone with another remote and directory");
    } finally {
      process.chdir(previous);
    }
  });
});
