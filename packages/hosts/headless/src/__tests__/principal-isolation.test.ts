import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import {
  askEveryTool,
  createAgent,
  createMemorySessionStore,
  providerDone,
  providerTextDelta,
  providerToolCall,
  toolCallContent,
} from "@arnilo/prism";
import { providerPackage } from "@arnilo/prism/provider-kit";
import { principalIsolationConformance } from "@arnilo/prism/testing";
import { createResumeAuthority, HeadlessError } from "../index.js";

describe("headless two-principal isolation conformance", () => {
  it("principal_isolation_headless", async () => {
    const store = createMemorySessionStore();
    const executed: string[] = [];
    let callSeq = 0;
    let sessSeq = 0;
    const approvalBySession = new Map<string, string>();

    const mockPkg = providerPackage("test-pi-headless", [
      {
        id: "mock",
        async *generate(request) {
          const last = request.messages.at(-1);
          if (last?.role === "tool") {
            yield providerTextDelta("approved-headless");
            yield providerDone();
            return;
          }
          const text =
            last?.role === "user"
              ? last.content
                  .filter((p): p is { readonly type: "text"; readonly text: string } => p.type === "text")
                  .map((p) => p.text)
                  .join(" ")
              : "";
          if (text.startsWith("suspend:")) {
            yield providerToolCall(toolCallContent(`headless-call-${++callSeq}`, "publish_draft", { text }));
            yield providerDone();
            return;
          }
          yield providerTextDelta(`reply:${text}`);
          yield providerDone();
        },
      },
    ]);

    // Task 1 (f): headless has no independent authentication wire (skipped: "single-principal wire"),
    // and exposes in-process ResumeAuthority built from pre-scoped agents over a shared backing store.
    const result = await principalIsolationConformance({
      surface: "headless",
      skipped: "single-principal wire",
      snapshot: (id) => store.list(id),
      isNotFound: (error) => error instanceof HeadlessError && error.code === "session_not_found",
      skipReasons: {
        list: "ResumeAuthority exposes session/resume only",
        search: "ResumeAuthority exposes session/resume only",
        fork: "ResumeAuthority exposes session/resume only",
        delete: "ResumeAuthority exposes session/resume only",
      },
      open: async (principal) => {
        const agent = await createAgent({
          id: `headless-${principal.id}`,
          model: { provider: "mock", model: "mock" },
          ownership: { tenantId: `tenant-${principal.id}`, userId: principal.id },
          principal,
          slots: { store },
          hooks: askEveryTool("approval required"),
          packages: [mockPkg],
          tools: {
            add: [
              {
                name: "publish_draft",
                parameters: { type: "object" },
                execute: (_args, context) => {
                  executed.push(context.toolCallId);
                  return { toolCallId: context.toolCallId, name: "publish_draft", value: "published" };
                },
              },
            ],
          },
        });
        const authority = createResumeAuthority(agent);
        return {
          async create({ marker }) {
            const id = `headless-${principal.id}-${++sessSeq}`;
            const session = await agent.session({ id, create: true });
            try {
              const settled = await session.run(`hello ${marker}`);
              assert.equal(settled.status, "completed");
              return id;
            } finally {
              await session.close();
            }
          },
          async createSuspended({ marker }) {
            const id = `headless-${principal.id}-susp-${++sessSeq}`;
            const session = await agent.session({ id, create: true });
            try {
              const settled = await session.run(`suspend:${marker}`, { interactive: false });
              const approvalId = settled.pending?.[0]?.approvalId;
              assert.equal(settled.status, "suspended");
              assert.ok(approvalId);
              approvalBySession.set(id, approvalId);
              return id;
            } finally {
              await session.close();
            }
          },
          async read(id) {
            const session = await authority.session(id);
            try {
              return await session.entries();
            } finally {
              await session.close();
            }
          },
          async resume(id) {
            const approvalId = approvalBySession.get(id) ?? "missing-approval";
            let terminal: string | undefined;
            for await (const event of authority.resume(id, [{ approvalId, outcome: "allow_once" }], { principal })) {
              if (event.type === "run.completed" || event.type === "run.failed") terminal = event.type;
            }
            assert.equal(terminal, "run.completed");
            return terminal;
          },
          close: () => agent.dispose(),
        };
      },
    });

    assert.equal(result.ok, true, JSON.stringify(result.failures));
    assert.deepEqual(result.failures, []);
    assert.equal(executed.length, 2);
    const wireSkip = result.skipped.find((c) => c.operation === "wire");
    assert.equal(wireSkip?.reason, "single-principal wire");
    assert.deepEqual([...new Set(result.skipped.filter((c) => c.operation !== "wire").map((c) => c.operation))].sort(), [
      "delete",
      "fork",
      "list",
      "search",
    ]);
  });
});
