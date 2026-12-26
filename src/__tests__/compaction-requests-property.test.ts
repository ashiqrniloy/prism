/**
 * Plan 223 Task 1: seeded random sessions (parallel rounds of any size, steering, refusals for size, failed runs that are
 * continued, reopened sessions, a child's links, turn checkpoints) in which the default compactor runs often. Whatever the
 * branch looks like, each request must be one a provider takes, and must only grow while nothing was compacted.
 */

import { expect, it } from "bun:test";
import {
  createAgent,
  createMemorySessionStore,
  type Message,
  providerDone,
  providerTextDelta,
  providerToolCall,
  type RunResult,
  rebuildSessionContext,
  type Session,
  toolCallContent,
} from "../index.js";
import { providerPackage } from "../provider-kit/index.js";

const SIZES = [50, 400, 3_000, 9_000, 20_000, 33_000, 50_000, 90_000];

function random(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** What a provider would refuse in `messages`, or `undefined`. */
function refusal(messages: readonly Message[]): string | undefined {
  const conversation = messages.filter((message) => message.role !== "system");
  if (conversation.length === 0) return "no conversation";
  const open = new Set<string>();
  const prompts = new Set<string>();
  for (const message of conversation) {
    if (message.role !== "tool" && open.size > 0) return "a call without its result";
    for (const block of message.content) {
      if (block.type === "tool_call") open.add(block.id);
      if (block.type === "tool_result" && !open.delete(block.toolCallId)) return "a result without its call";
      if (message.role === "user" && block.type === "text") {
        if (prompts.has(block.text)) return `sent twice: ${block.text.slice(0, 20)}`;
        prompts.add(block.text);
      }
    }
  }
  return open.size > 0 ? "a call without its result" : undefined;
}

async function play(seed: number): Promise<{ readonly compactions: number; readonly requests: number }> {
  const next = random(seed * 7919 + 13);
  const int = (n: number) => Math.floor(next() * n);
  const requests: (readonly Message[])[] = [];
  const problems: string[] = [];
  const store = createMemorySessionStore();
  const append = store.append.bind(store);
  let compactions = 0;
  let seen = -1;
  let steers = 0;
  let session: Session;
  store.append = (entry, options) => {
    if (entry.kind === "compaction") compactions += 1;
    return append(entry, options);
  };
  const keepRecentEntries = next() < 0.3 ? int(4) : undefined;
  const durability = next() < 0.4 ? ("turn" as const) : undefined;
  const open = () =>
    createAgent({
      model: { provider: "mock", model: "m", limits: { contextWindow: 20_000, maxOutputTokens: 500 } },
      ...(keepRecentEntries === undefined ? {} : { compaction: { keepRecentEntries } }),
      ...(durability ? { durability } : {}),
      sessionLimits: { maxRuns: 100 },
      limits: { maxTurns: 12 },
      slots: { store },
      packages: [
        providerPackage("p", [
          {
            id: "mock",
            async *generate(request) {
              const n = requests.length;
              const refused = refusal(request.messages);
              if (refused) problems.push(`request ${n}: ${refused}`);
              const before = requests.at(-1);
              if (before && seen === compactions && JSON.stringify(request.messages.slice(0, before.length)) !== JSON.stringify(before))
                problems.push(`request ${n}: the prefix changed without a compaction`);
              seen = compactions;
              requests.push(structuredClone(request.messages));
              const kind = next();
              if (next() < 0.15) session.steer(`steer ${steers++}`);
              if (kind < 0.06) yield { type: "error", error: { name: "E", message: "too long", failureClass: "context_overflow" } };
              else if (kind < 0.1) yield { type: "error", error: { name: "E", message: "bad", failureClass: "permanent" } };
              else {
                const calls = kind < 0.25 ? 0 : 1 + Math.floor(next() * next() * 5);
                if (calls === 0) yield providerTextDelta(`answer ${n}`);
                for (let i = 0; i < calls; i += 1) {
                  yield providerToolCall(toolCallContent(`c${n}_${i}`, "read", { chars: SIZES[int(SIZES.length)] ?? 0 }));
                }
                yield providerDone();
              }
            },
          },
        ]),
      ],
      tools: {
        add: [
          {
            name: "read",
            description: "Returns `chars` characters.",
            parameters: { type: "object", properties: { chars: { type: "number" } } },
            execute: (args, context) => ({
              toolCallId: context.toolCallId,
              name: "read",
              value: "x".repeat((args as { chars: number }).chars),
            }),
          },
        ],
      },
    });
  let agent = await open();
  if (next() < 0.3) {
    await agent.session({ id: "root", create: true });
    session = await agent.session({ id: "s", create: true, parent: { sessionId: "root" } });
  } else session = await agent.session({ id: "s", create: true });
  let last: RunResult | undefined;
  for (let run = 0; run < 5; run += 1) {
    if (last?.status === "failed" && next() < 0.5) last = await session.continue().catch(() => undefined);
    else last = await session.run(`prompt ${run} ${"q".repeat([100, 100, 8_000, 30_000][int(4)] ?? 0)}`);
    if (next() < 0.2) await session.compact();
    if (next() < 0.4) {
      const before = await session.messages();
      await agent.dispose();
      agent = await open();
      session = await agent.session({ id: "s" });
      expect(await session.messages()).toEqual([...before]);
      seen = -1;
    }
  }
  expect([...rebuildSessionContext(await store.list("s")).messages]).toEqual([...(await session.messages())]);
  await agent.dispose();
  expect({ seed, problems }).toEqual({ seed, problems: [] });
  return { compactions, requests: requests.length };
}

it("every request of 60 random sessions is one a provider takes, and only a compaction changes its prefix", async () => {
  const played = [];
  for (let seed = 0; seed < 60; seed += 1) played.push(await play(seed));
  // The sessions must do the work the checks are about.
  expect(played.reduce((sum, one) => sum + one.requests, 0)).toBeGreaterThan(800);
  expect(played.reduce((sum, one) => sum + one.compactions, 0)).toBeGreaterThan(300);
}, 60_000);
