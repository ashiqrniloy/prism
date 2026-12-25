import assert from "node:assert/strict";
import {
  type AgentEvent,
  createAgent,
  createMemorySessionStore,
  type Message,
  type ModelProvider,
  providerDone,
  providerTextDelta,
  toolCallContent,
} from "@arnilo/prism";
import { providerPackage } from "@arnilo/prism/provider-kit";
import { mockProvider } from "@arnilo/prism/testing";

/**
 * Limits for long tasks: a 2 MiB tool result kept in the store and read in part, a per-tool budget, and a hook time limit.
 * The model sees a cut result with a ref and reads one line from the middle with `read_tool_result`. A second call of
 * `web_search` is blocked by its budget while the run goes on. In a second run a hook that never settles is given up
 * after 50 ms. Offline on a scripted provider; no credential.
 * Run: bun examples/long-task-limits.ts
 */

const LINE_BYTES = 64;
const REPORT_BYTES = 2 * 1024 * 1024;
/** 32,768 lines of 64 bytes, so the example knows what the model must find at an offset. */
const reportLine = (index: number): string => `${`row ${index}`.padEnd(LINE_BYTES - 1, ".")}\n`;
const REPORT = Array.from({ length: REPORT_BYTES / LINE_BYTES }, (_, index) => reportLine(index)).join("");
const MIDDLE = REPORT_BYTES / 2;

/** The text of the newest tool result: what the model was told. */
function lastToolText(messages: readonly Message[]): string {
  return JSON.stringify(messages.filter((message) => message.role === "tool").at(-1)?.content ?? []);
}

/** Calls the report tool, reads the middle of the stored result, searches twice, then answers. */
function scriptedModel(): ModelProvider {
  let turn = 0;
  return {
    id: "mock",
    async *generate(request) {
      turn += 1;
      if (turn === 1) yield { type: "tool_call", call: toolCallContent("report-1", "export_report", {}) };
      else if (turn === 2) {
        const ref = /prism-result:[0-9a-f]{32}/.exec(lastToolText(request.messages))?.[0] ?? "no ref in the cut result";
        yield { type: "tool_call", call: toolCallContent("read-1", "read_tool_result", { ref, offset: MIDDLE, length: LINE_BYTES }) };
      } else if (turn <= 4) yield { type: "tool_call", call: toolCallContent(`search-${turn}`, "web_search", { query: "prism" }) };
      else yield providerTextDelta("done");
      yield providerDone();
    },
  };
}

async function offloadAndBudget() {
  let searches = 0;
  const agent = await createAgent({
    id: "long-task",
    model: { provider: "mock", model: "demo" },
    // The memory, JSONL, SQLite and Postgres stores keep a cut result; another store would only cut it.
    slots: { store: createMemorySessionStore() },
    packages: [providerPackage("scripted-provider", [scriptedModel()])],
    limits: { maxToolResultBytes: 32 * 1024 },
    tools: {
      add: [
        {
          name: "export_report",
          description: "Exports the whole report",
          parameters: { type: "object", properties: {} },
          effects: ["read"],
          execute: (_args, context) => ({ toolCallId: context.toolCallId, name: "export_report", value: REPORT }),
        },
        {
          name: "web_search",
          description: "Searches the web",
          parameters: { type: "object", properties: { query: { type: "string" } } },
          effects: ["network"],
          execute: (_args, context) => {
            searches += 1;
            return { toolCallId: context.toolCallId, name: "web_search", value: "one hit" };
          },
        },
      ],
      budgets: { web_search: { maxCallsPerRun: 1 } },
    },
  });
  const session = await agent.session({ id: "report", create: true });
  const result = await session.run("Summarize the report");
  const toolTexts = (await session.messages())
    .filter((message) => message.role === "tool")
    .map((message) => JSON.stringify(message.content));
  await agent.dispose();

  const [cut = "", page = "", , blocked = ""] = toolTexts;
  assert.equal(result.status, "completed");
  assert.ok(cut.length < 64 * 1024 && cut.includes("read_tool_result"), "the branch must hold the cut result, not the report");
  assert.ok(!cut.includes(reportLine(MIDDLE / LINE_BYTES).trim()), "the cut result must not hold the middle of the report");
  assert.ok(page.includes(reportLine(MIDDLE / LINE_BYTES).trim()), "the page must hold the line at the offset");
  assert.equal(searches, 1);
  assert.ok(blocked.includes("tool_budget_exhausted"), "the second search must be blocked by its budget");
  assert.deepEqual(result.toolBudgets, [{ name: "web_search", used: 1, max: 1 }]);
  return {
    status: result.status,
    reportBytes: REPORT.length,
    shownBytes: cut.length,
    page: /\[tool result bytes[^\]]*\]/.exec(page)?.[0],
    toolBudgets: result.toolBudgets,
  };
}

async function stuckHook() {
  const agent = await createAgent({
    id: "stuck-hook",
    model: { provider: "mock", model: "demo" },
    packages: [mockProvider([[providerTextDelta("done"), providerDone()]])],
    limits: { maxHookTimeMs: 50 },
    hooks: (hooks) => {
      // Without the limit this handler would hold the run for ever. `onError: "ignore"` keeps the request as it was.
      hooks.on("model.request", () => new Promise<never>(() => {}), { id: "never-settles", onError: "ignore" });
    },
  });
  const events: AgentEvent[] = [];
  for await (const event of (await agent.session()).stream("hello")) events.push(event);
  await agent.dispose();

  const hookErrors = events.flatMap((event) => (event.type === "hook.error" ? [{ hook: event.hook, code: event.error.code }] : []));
  const end = events.at(-1)?.type;
  assert.equal(end, "run.completed", "a stuck optional hook must not fail the run");
  assert.deepEqual(hookErrors, [{ hook: "model.request", code: "ERR_PRISM_HOOK_TIMEOUT" }]);
  return { end, hookErrors };
}

export async function demo(): Promise<Record<string, unknown>> {
  return { offloadAndBudget: await offloadAndBudget(), stuckHook: await stuckHook() };
}

if (import.meta.url === `file://${process.argv[1]}`) console.log(JSON.stringify(await demo()));
