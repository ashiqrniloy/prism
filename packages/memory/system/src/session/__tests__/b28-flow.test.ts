/**
 * Plan 260.2 Task 8: the B28 shape from Clay's request, end to end across Parts A, B and C. A T2-like role session
 * meets a fact only in tool activity; the conductor links it, records a gate failure for T6, and a query-ranked view
 * for T6 puts the T2 fact first. `memory:session:recall` then opens the original tool output through the host reader.
 */
import { describe, expect, it } from "bun:test";
import {
  createAgent,
  createMemorySessionStore,
  createSecretRedactor,
  definePackage,
  type JsonObject,
  type ModelProvider,
  type PackageAPI,
  providerDone,
  providerTextDelta,
  providerToolCall,
  type SessionContext,
  toolCallContent,
} from "@arnilo/prism";
import { providerPackage } from "@arnilo/prism/provider-kit";
import memorySystem, { foldObservationalMemoryLedger, type MemoryEventKind } from "../../index.js";
import { recordData } from "../ledger.js";
import { hostPackage, MODEL, must, settle, storeReader, userText } from "./linked-harness.js";

const T2 = "T2 implementer";
const T3 = "T3 implementer";
/** The fact: only the tool's output carries it, never a user or assistant message. */
const FACT = "catalog.rs: CatalogRenderer uses serde_json::to_string_pretty to render pretty JSON";
/** A second line of the original that no record repeats: recall must reach the original to show it. */
const ORIGINAL_ONLY = "note: the renderer lives behind the `pretty` feature flag (original-only marker 7f3c)";
const GATE = "T6 gate failed: render_pretty test expected indented output";
const QUERY = "T6 Render pretty JSON: catalog.rs serde renderer";

/** A batch line as a worker would note it: a message's text or tool result, else the line itself. */
function plain(line: string): string {
  const at = line.indexOf(": ");
  try {
    const message = JSON.parse(line.slice(at + 2)) as { role: string; content: { text?: string; result?: unknown }[] };
    const text = message.content.map((part) => part.text ?? (typeof part.result === "string" ? part.result : "")).join(" ");
    return `${message.role}: ${text.split("\n")[0]}`;
  } catch {
    return line;
  }
}

/**
 * Main model: "inspect the catalog" calls `inspect_catalog`, "build it" calls `run_build`, anything else answers
 * "ok". STM worker: one record per batch line, its description the line's first text line (`error` for an event
 * line that says "failed"), citing that line's id.
 */
function b28Provider(stm: string[]): ModelProvider {
  let calls = 0;
  return {
    id: "main",
    async *generate(request) {
      calls += 1;
      if ((request.tools ?? []).some((tool) => tool.name === "record_event")) {
        if (request.messages.some((message) => message.role === "tool")) return yield providerDone();
        const text = userText(request);
        stm.push(text);
        for (const [index, match] of [...text.matchAll(/^\[[^\]]+\] \[([^\]]+)\] (.+)$/gm)].entries()) {
          const line = plain(must(match[2]));
          const kind: MemoryEventKind = /^event .*failed/.test(line) ? "error" : "result";
          yield providerToolCall(
            toolCallContent(`s${calls}-${index}`, "record_event", {
              kind,
              description: line.slice(0, 240),
              sourceEntryIds: [must(match[1])],
            } as never),
          );
        }
        return yield providerDone();
      }
      const answered = request.messages.at(-1)?.role === "tool";
      const last = userText(request).split("\n").at(-1) ?? "";
      if (!answered && last.includes("inspect the catalog")) yield providerToolCall(toolCallContent(`i${calls}`, "inspect_catalog", {}));
      else if (!answered && last.includes("build it")) yield providerToolCall(toolCallContent(`b${calls}`, "run_build", {}));
      else yield providerTextDelta("ok");
      yield providerDone();
    },
  };
}

const roleTools = (catalog: string) =>
  definePackage({
    name: "@test/b28-role-tools",
    version: "0.0.0",
    requires: { api: 3 },
    setup(prism) {
      const result = (name: string, text: string) => (_args: unknown, context: { toolCallId: string }) => ({
        toolCallId: context.toolCallId,
        name,
        value: text,
        content: [{ type: "text" as const, text }],
      });
      const parameters = { type: "object", properties: {}, additionalProperties: false } as const;
      prism.tools.register({
        name: "inspect_catalog",
        description: "Reads catalog.rs.",
        parameters,
        execute: result("inspect_catalog", catalog),
      });
      prism.tools.register({ name: "run_build", description: "Runs the build.", parameters, execute: result("run_build", "BUILD-OK") });
    },
  })();

/**
 * A conductor agent (memory system, host reader) and a role agent (no memory) on one store. `redactor` goes to both
 * agents, as the README's linked-session contract asks ("redacted at the linked agent's append").
 */
async function conductorAndRole(options: { catalog?: string; redactor?: ReturnType<typeof createSecretRedactor> } = {}) {
  const store = createMemorySessionStore();
  const stm: string[] = [];
  const reads: string[] = [];
  const gets: string[] = [];
  const base = storeReader(store, reads);
  // `get` (recall's originals) is logged here; `read` (observation) by the store reader.
  const reader = {
    read: base.read,
    get(sessionId: string, ids: readonly string[]) {
      gets.push(sessionId);
      return base.get(sessionId, ids);
    },
  };
  const handle: { prism?: PackageAPI; context?: SessionContext } = {};
  const provider = () => providerPackage("main-provider", [b28Provider(stm)]);
  const owner = await createAgent({
    model: MODEL,
    packages: [provider(), hostPackage(reader, handle), memorySystem({ enabled: true, stm: { triggerTokens: 1, verbatimUserChars: 0 } })],
    slots: { store },
    ...(options.redactor ? { redactor: options.redactor } : {}),
  });
  const role = await createAgent({
    model: MODEL,
    packages: [provider(), roleTools(options.catalog ?? `${FACT}\n${ORIGINAL_ONLY}`)],
    slots: { store },
    ...(options.redactor ? { redactor: options.redactor } : {}),
  });
  const conductor = await owner.session({ id: "conductor", create: true });
  const run = (name: string, args: JsonObject) =>
    owner.commands.run(name, args, { session: conductor }) as Promise<JsonObject & { text: string }>;
  const h = { status: () => run("memory:session:status", {}) } as never;
  const dispose = async () => {
    await owner.dispose();
    await role.dispose();
  };
  return { store, stm, reads, gets, owner, role, conductor, run, settle: () => settle(h), dispose };
}

describe("B28 flow: link, observe, record, view, recall (plan 260.2 Task 8)", () => {
  it("b28_fact_reaches_t6_view_and_recall", async () => {
    const { store, stm, reads, gets, role, conductor, run, ...flow } = await conductorAndRole();
    try {
      // The role sessions work on their own agent, sharing the host store.
      await (await role.session({ id: "role-t2", create: true })).run("inspect the catalog");
      await (await role.session({ id: "role-t3", create: true })).run("build it");
      const t2Entries = await store.list("role-t2");
      const toolEntry = must(
        t2Entries.find((entry) => JSON.stringify(entry).includes("to_string_pretty") && JSON.stringify(entry).includes('"tool"')),
        "T2 tool result entry",
      );
      // The fact appears in tool activity only: no user or assistant message of T2 carries it.
      for (const entry of t2Entries) {
        const message = (entry as { message?: { role?: string } }).message;
        if (message?.role === "user" || message?.role === "assistant") expect(JSON.stringify(message)).not.toContain("to_string_pretty");
      }

      await conductor.run("Plan the T6 work");

      // Part A: link both role sessions, record the gate failure, observe now.
      expect(await run("memory:session:link", { sessionId: "role-t2", label: T2 })).toMatchObject({ ok: true, linked: true });
      expect(await run("memory:session:link", { sessionId: "role-t3", label: T3 })).toMatchObject({ ok: true, linked: true });
      expect(await run("memory:session:record", { kind: "error", label: "gate", text: GATE })).toMatchObject({
        ok: true,
        recorded: true,
      });
      expect(await run("memory:session:observe", { wait: true })).toMatchObject({ ok: true });
      await flow.settle();
      expect(stm.some((prompt) => prompt.includes(`entries of the linked session "${T2}"`))).toBe(true);

      const ledger = foldObservationalMemoryLedger((await conductor.entries()).map((entry) => recordData(entry) as never));
      const fact = must(
        ledger.observations.find((item) => item.source?.label === T2 && item.description.includes("to_string_pretty")),
        "T2 fact record",
      );
      expect(fact.sourceEntryIds).toContain(toolEntry.id);
      const gate = must(
        ledger.observations.find((item) => item.source?.kind === "event" && item.kind === "error"),
        "gate record",
      );
      expect(gate.description).toContain("T6 gate failed");

      // Part B: the query-ranked view for T6 puts the T2 fact first, then the gate failure, labelled by source.
      const readsBefore = reads.length;
      const view = await run("memory:session:view", { sources: [T2, T3, "gate"], query: QUERY, limit: 10, maxBytes: 8_192 });
      const shown = [...view.text.matchAll(/^- \[([a-z0-9]+)\]/gm)].map((match) => match[1]);
      expect(shown[0]).toBe(fact.id);
      expect(shown).toContain(gate.id);
      expect(view.text).toContain(`[${T2}] result`);
      expect(view.text).toContain("[gate] error");
      expect(view.bytes).toBe(Buffer.byteLength(view.text, "utf8"));
      expect(view.bytes as number).toBeLessThanOrEqual(8_192);
      // The view reads no linked session.
      expect(reads.length).toBe(readsBefore);
      expect(gets).toEqual([]);

      // Part C: recall opens the original tool output, beyond what the record says.
      expect(fact.description).not.toContain("original-only marker");
      const recalled = await run("memory:session:recall", { ids: [fact.id], detail: "full" });
      expect(recalled).toMatchObject({
        ok: true,
        found: true,
        records: [{ id: fact.id, found: true, source: { kind: "session", label: T2 } }],
      });
      expect(recalled.text).toContain(`[${toolEntry.id}]`);
      expect(recalled.text).toContain(FACT);
      expect(recalled.text).toContain(ORIGINAL_ONLY);
      expect(gets).toEqual(["role-t2"]);
      const entry = await run("memory:session:recall", { entry: toolEntry.id });
      expect(entry.text).toContain(ORIGINAL_ONLY);
    } finally {
      await flow.dispose();
    }
  });

  it("b28_secrets_redacted_across_link_record_recall_view", async () => {
    const SECRET = "sk-live-b28-0123456789abcdef";
    const { store, stm, role, conductor, run, ...flow } = await conductorAndRole({
      catalog: `${FACT} (deploy token ${SECRET})\n${ORIGINAL_ONLY}`,
      redactor: createSecretRedactor([SECRET]),
    });
    try {
      // The role's tool returned the secret; the role agent redacted it at append.
      await (await role.session({ id: "role-t2", create: true })).run("inspect the catalog");
      const t2 = JSON.stringify(await store.list("role-t2"));
      expect(t2).toContain("to_string_pretty");
      expect(t2).not.toContain(SECRET);
      await conductor.run("Plan the T6 work");
      // Link: a refusal's error text is redacted too.
      const failing = await run("memory:session:link", { sessionId: "missing-role", label: "T9 implementer" });
      expect(JSON.stringify(failing)).not.toContain(SECRET);
      expect(await run("memory:session:link", { sessionId: "role-t2", label: T2 })).toMatchObject({ ok: true, linked: true });
      // Record: the event text is redacted at record time.
      expect(await run("memory:session:record", { kind: "error", label: "gate", text: `${GATE} with ${SECRET}` })).toMatchObject({
        ok: true,
        recorded: true,
      });
      expect(await run("memory:session:observe", { wait: true })).toMatchObject({ ok: true });
      await flow.settle();
      // The STM worker saw the linked tool output and the event, never the secret.
      expect(stm.some((prompt) => prompt.includes("to_string_pretty"))).toBe(true);
      expect(JSON.stringify(stm)).not.toContain(SECRET);
      expect(JSON.stringify(await conductor.entries())).not.toContain(SECRET);
      // The raw store too: the kernel's redactor masks package-state appends (the event record included) before they land.
      expect(JSON.stringify(await store.list("conductor"))).not.toContain(SECRET);
      const ledger = foldObservationalMemoryLedger((await conductor.entries()).map((entry) => recordData(entry) as never));
      const fact = must(ledger.observations.find((item) => item.source?.label === T2 && item.description.includes("to_string_pretty")));
      // View, filtered and not.
      for (const args of [{}, { query: QUERY, sources: [T2, "gate"], maxBytes: 8_192 }] as JsonObject[])
        expect((await run("memory:session:view", args)).text).not.toContain(SECRET);
      // Recall: the linked original, as the linked agent stored it.
      const recalled = await run("memory:session:recall", { ids: [fact.id], detail: "full" });
      expect(recalled.text).toContain(ORIGINAL_ONLY);
      expect(JSON.stringify(recalled)).not.toContain(SECRET);
      const entryId = must(fact.sourceEntryIds[0]);
      expect(JSON.stringify(await run("memory:session:recall", { entry: entryId }))).not.toContain(SECRET);
      expect(JSON.stringify(await run("memory:session:status", {}))).not.toContain(SECRET);
    } finally {
      await flow.dispose();
    }
  });
});
