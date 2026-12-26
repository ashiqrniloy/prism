import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createAgent,
  createMemorySessionStore,
  definePackage,
  type JsonObject,
  type ModelProvider,
  type ProviderEvent,
  type ProviderRequest,
  providerDone,
  providerTextDelta,
  providerToolCall,
  toolCallContent,
} from "@arnilo/prism";
import { createMemoryCheckpointStore } from "@arnilo/prism-extensions/workflows";
import { createScheduler, type SchedulerClock } from "@arnilo/prism-hosts/headless";
import memorySystem from "@arnilo/prism-memory-system";

/**
 * Sleep (plan 221 Task 2): a three-session lifecycle with a sleep between sessions, run by a host scheduler on a fake
 * clock. Each session writes one long-term note through `memory.insert`; the scheduler's `memory:sleep` command target
 * fires once per simulated night.
 *
 * - A sleep after new writes reads the scope (the `forget` job: archive and capacity, no model call).
 * - Its last job, `pack`, stores the night's new notes in fewer bytes; recall answers the same.
 * - A second sleep with nothing new reads and packs nothing: each job's cursor matches the store's change sequence.
 * - Every run emits `memory.sleep.completed`.
 *
 * The provider is an inline script and the clock is fake, so the demo is deterministic and network-free.
 * Run: `bun examples/memory-sleep.ts` (`--json` prints the report).
 */

const FACTS = ["Deploys go to the canary pool first.", "The release gate reads budgets.json.", "CI runs bun with a timeout."] as const;

/** The main model writes the session's fact once, then answers. */
function answer(request: ProviderRequest, fact: string): ProviderEvent[] {
  const offered = request.tools?.some((tool) => tool.name === "memory.insert") === true;
  const answered = request.messages.some((message) => message.role === "tool");
  if (offered && !answered) {
    return [
      providerToolCall(toolCallContent(`insert-${fact.length}`, "memory.insert", { text: fact, kind: "fact", scope: "project" })),
      providerDone(),
    ];
  }
  return [providerTextDelta("Noted."), providerDone()];
}

/** A clock the demo advances by hand: no timer ever fires on its own. */
function fakeClock(start: string): SchedulerClock & { advance(ms: number): void } {
  let now = Date.parse(start);
  return {
    now: () => now,
    sleep: (_ms, signal) => new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true })),
    advance(ms) {
      now += ms;
    },
  };
}

export interface SleepDemoReport {
  readonly nights: readonly { readonly read: number; readonly written: number; readonly calls: number; readonly packed: number }[];
  readonly quietRead: number;
  readonly quietPacked: number;
  readonly events: number;
}

export async function runSleepDemo(): Promise<SleepDemoReport> {
  const root = await mkdtemp(join(tmpdir(), "prism-memory-sleep-"));
  let fact: string = FACTS[0];
  const events: JsonObject[] = [];
  const provider: ModelProvider = {
    id: "mock",
    async *generate(request) {
      yield* answer(request, fact);
    },
  };
  const host = definePackage({
    name: "@example/memory-sleep-host",
    version: "0.0.0",
    description: "The demo's scripted provider and a listener for memory.sleep.completed.",
    requires: { api: 2 },
    setup(prism) {
      prism.providers.register(provider);
      prism.hooks.on("package.event", (event) => {
        if (String((event as { name?: unknown }).name).endsWith("memory.sleep.completed"))
          events.push((event as { data: JsonObject }).data);
      });
    },
  })();
  const agent = await createAgent({
    id: "memory-sleep",
    model: { provider: "mock", model: "main" },
    slots: { store: createMemorySessionStore() },
    // Long-term memory alone, plus Sleep. The JSONL/in-memory session store has no `leases` service, so Sleep's lease
    // is in-process here; a multi-process host uses the SQLite or Postgres session store.
    packages: [host, memorySystem({ stm: false, ltm: { tools: { root } }, sleep: { maxModelCalls: 10 } })],
  });
  const clock = fakeClock("2026-12-01T12:00:00Z");
  const scheduler = createScheduler({
    checkpoints: createMemoryCheckpointStore(),
    leases: false,
    ownership: {},
    clock,
    targets: { sleep: { kind: "command", agent, command: "memory:sleep", input: {} } },
  });
  await scheduler.schedule({ id: "memory-sleep", target: "sleep", cron: "0 3 * * *", tz: "UTC" });
  /** One job's part of the last sleep's report. */
  const job = (name: string) => (events.at(-1)?.jobs as JsonObject | undefined)?.[name] as JsonObject | undefined;
  const nights: { read: number; written: number; calls: number; packed: number }[] = [];
  try {
    for (const [index, next] of FACTS.entries()) {
      fact = next;
      const session = await agent.session({ id: `day-${index + 1}`, create: true });
      await session.run(`Remember this: ${next}`);
      await session.close();
      // Night: the scheduler's command target runs `memory:sleep` (a package command: no model turn).
      clock.advance(24 * 60 * 60 * 1000);
      const firing = await scheduler.trigger("sleep");
      assert.equal(firing.status, "completed");
      const forget = job("forget");
      nights.push({
        read: Number(forget?.read ?? 0),
        written: Number(forget?.written ?? 0),
        calls: Number(events.at(-1)?.calls ?? 0),
        packed: Number(job("pack")?.written ?? 0),
      });
    }
    // A second sleep the same night: nothing changed since the cursor, so the jobs read and pack nothing.
    await scheduler.trigger("sleep");
    return {
      nights,
      quietRead: Number(job("forget")?.read ?? 0),
      quietPacked: Number(job("pack")?.written ?? 0),
      events: events.length,
    };
  } finally {
    await scheduler.stop();
    await agent.dispose();
    await rm(root, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const report = await runSleepDemo();
  // Each night reads the notes written so far: one, two, then three. No night calls a model.
  assert.deepEqual(
    report.nights.map((night) => night.read),
    [1, 2, 3],
  );
  assert.ok(report.nights.every((night) => night.calls === 0));
  assert.equal(report.quietRead, 0);
  // Each night's new note is packed that night, and a quiet sleep has none to pack.
  assert.ok(report.nights.every((night) => night.packed >= 1));
  assert.equal(report.quietPacked, 0);
  assert.equal(report.events, 4);
  if (process.argv.includes("--json")) console.log(JSON.stringify(report));
  else
    console.log(`memory-sleep: nights read ${report.nights.map((night) => night.read).join(", ")}; quiet sleep read ${report.quietRead}`);
}
