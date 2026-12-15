import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import {
  type AgentEventRecord,
  askEveryTool,
  createAgent,
  createMemorySessionStore,
  type OwnershipScope,
  type Principal,
  providerDone,
  providerTextDelta,
  providerToolCall,
  toolCallContent,
} from "@arnilo/prism";
import { providerPackage } from "@arnilo/prism/provider-kit";
import { principalIsolationConformance } from "@arnilo/prism/testing";
import { EventType } from "@ag-ui/core";
import { AgUiError, createAgUiHandler, createPersistenceAgUiReplay } from "../index.js";

const ENDPOINT = "https://ag-ui.example.test/run";

interface TestAuth {
  readonly principal: Principal;
  readonly ownership: OwnershipScope;
}

const TOKENS: Readonly<Record<string, TestAuth>> = {
  "Bearer token-alice": {
    principal: { kind: "user", id: "alice" },
    ownership: { tenantId: "tenant-alice", userId: "alice" },
  },
  "Bearer token-bob": {
    principal: { kind: "user", id: "bob" },
    ownership: { tenantId: "tenant-bob", userId: "bob" },
  },
};

function requestFor(principal: Principal, body: Record<string, unknown>): Request {
  return new Request(ENDPOINT, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer token-${principal.id}`,
    },
    body: JSON.stringify({
      state: {},
      messages: [],
      tools: [],
      context: [],
      forwardedProps: {},
      ...body,
    }),
  });
}

async function parseSse(response: Response): Promise<Array<Record<string, unknown>>> {
  const text = await response.text();
  const out: Array<Record<string, unknown>> = [];
  for (const chunk of text.split("\n\n")) {
    const line = chunk.split("\n").find((entry) => entry.startsWith("data: "));
    if (!line) continue;
    out.push(JSON.parse(line.slice(6)) as Record<string, unknown>);
  }
  return out;
}

describe("AG-UI two-principal isolation conformance", () => {
  it("principal_isolation_ag_ui", async () => {
    const store = createMemorySessionStore();
    const executed: string[] = [];
    let callSeq = 0;
    const eventRecords: AgentEventRecord[] = [];
    const runMeta = new Map<string, { readonly runId: string; readonly ownership: OwnershipScope }>();

    const kernelRunByThread = new Map<string, string>();
    let seq = 0;
    const recordEvent = (event: import("@arnilo/prism").AgentEvent) => {
      const sessionId = "sessionId" in event && typeof event.sessionId === "string" ? event.sessionId : undefined;
      const runId = "runId" in event && typeof event.runId === "string" ? event.runId : undefined;
      if (!sessionId || !runId) return;
      kernelRunByThread.set(sessionId, runId);
      const meta = runMeta.get(sessionId);
      eventRecords.push({
        id: `ev-${++seq}`,
        sessionId,
        runId,
        type: event.type,
        timestamp: new Date().toISOString(),
        event,
        redacted: true,
        ...(meta ? { tenantId: meta.ownership.tenantId, userId: meta.ownership.userId } : {}),
      });
    };

    const agent = await createAgent({
      id: "ag-ui-principal-isolation",
      model: { provider: "mock", model: "mock" },
      slots: { store },
      hooks: (h) => {
        askEveryTool("approval required")(h);
        h.on("run.started", recordEvent);
        h.on("message.completed", recordEvent);
        h.on("run.completed", recordEvent);
      },
      packages: [
        providerPackage("test-pi-ag-ui", [
          {
            id: "mock",
            async *generate(request) {
              const last = request.messages.at(-1);
              if (last?.role === "tool") {
                yield providerTextDelta("approved");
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
                yield providerToolCall(toolCallContent(`agui-call-${++callSeq}`, "publish_draft", { text }));
                yield providerDone();
                return;
              }
              yield providerTextDelta(`reply:${text}`);
              yield providerDone();
            },
          },
        ]),
      ],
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

    const authorize = ({ request }: { readonly request: Request }): TestAuth | false => {
      const header = request.headers.get("authorization") ?? "";
      return TOKENS[header] ?? false;
    };

    const handler = createAgUiHandler(agent, { authorize });

    const replay = createPersistenceAgUiReplay<TestAuth>(
      {
        async queryEvents(query) {
          const items = eventRecords.filter(
            (record) =>
              record.sessionId === query.sessionId &&
              record.runId === query.runId &&
              (query.tenantId === undefined || record.tenantId === query.tenantId) &&
              (query.userId === undefined || record.userId === query.userId),
          );
          return { items };
        },
      },
      {
        resolveRun: ({ threadId, runId }) => ({
          threadId,
          runId,
          ref: { sessionId: threadId, runId: kernelRunByThread.get(threadId) ?? runId },
        }),
        ownership: (auth) => auth.ownership,
      },
    );

    const interruptByThread = new Map<string, string>();
    const runIdByThread = new Map<string, string>();
    let runSeq = 0;

    try {
      const result = await principalIsolationConformance(
        {
          surface: "ag-ui",
          snapshot: (id) => store.list(id),
          skipReasons: {
            list: "AG-UI wire exposes no session list endpoint",
            search: "AG-UI wire exposes no session search endpoint",
            fork: "AG-UI wire exposes no session fork endpoint",
            delete: "AG-UI wire exposes no session delete endpoint",
          },
          open: (principal) => {
            const auth = TOKENS[`Bearer token-${principal.id}`];
            if (!auth) throw new Error(`missing auth fixture for ${principal.id}`);
            return {
              async create({ marker }) {
                const threadId = `thread-${principal.id}-${++runSeq}`;
                const runId = `run-${runSeq}`;
                runMeta.set(threadId, { runId, ownership: auth.ownership });
                const response = await handler(
                  requestFor(principal, {
                    threadId,
                    runId,
                    messages: [{ id: `m-${runSeq}`, role: "user", content: `hello ${marker}` }],
                  }),
                );
                assert.equal(response.status, 200);
                const events = await parseSse(response);
                assert.equal(events.at(-1)?.type, EventType.RUN_FINISHED);
                runIdByThread.set(threadId, runId);
                return threadId;
              },
              async createSuspended({ marker }) {
                const threadId = `thread-${principal.id}-susp-${++runSeq}`;
                const runId = `run-${runSeq}`;
                runMeta.set(threadId, { runId, ownership: auth.ownership });
                const response = await handler(
                  requestFor(principal, {
                    threadId,
                    runId,
                    messages: [{ id: `m-${runSeq}`, role: "user", content: `suspend:${marker}` }],
                  }),
                );
                assert.equal(response.status, 200);
                const events = await parseSse(response);
                const finish = events.at(-1) as { outcome?: { type?: string; interrupts?: Array<{ id: string }> } } | undefined;
                const interruptId = finish?.outcome?.interrupts?.[0]?.id;
                if (finish?.outcome?.type !== "interrupt" || !interruptId) {
                  throw new Error(`expected AG-UI interrupt; got ${JSON.stringify(finish)}`);
                }
                interruptByThread.set(threadId, interruptId);
                runIdByThread.set(threadId, runId);
                return threadId;
              },
              async read(id) {
                const runId = runIdByThread.get(id) ?? `missing-run-${id}`;
                const page = await replay.page({ threadId: id, runId, authorization: auth });
                if (page.records.length === 0) {
                  throw new AgUiError("ERR_PRISM_AG_UI_NOT_FOUND", "Run not found");
                }
                return page.records.map((r) => ({ id: r.id, type: r.event.type }));
              },
              async resume(id) {
                const interruptId = interruptByThread.get(id) ?? `missing-interrupt-${id}`;
                const response = await handler(
                  requestFor(principal, {
                    threadId: id,
                    runId: `resume-${++runSeq}`,
                    resume: [{ interruptId, status: "resolved", payload: { outcome: "allow_once" } }],
                  }),
                );
                if (!response.ok) {
                  const payload = (await response.json()) as { error?: { code?: string; message?: string } };
                  throw Object.assign(new Error(payload.error?.message ?? "error"), {
                    code: payload.error?.code,
                    status: response.status,
                  });
                }
                const events = await parseSse(response);
                assert.equal(events.at(-1)?.type, EventType.RUN_FINISHED);
                return events.length;
              },
            };
          },
        },
        {
          principals: [
            { kind: "user", id: "alice" },
            { kind: "user", id: "bob" },
          ],
        },
      );

      assert.equal(result.ok, true, JSON.stringify(result.failures));
      assert.deepEqual(result.failures, []);
      assert.equal(executed.length, 2);
      assert.deepEqual([...new Set(result.skipped.map((c) => c.operation))].sort(), ["delete", "fork", "list", "search"]);

      // Also verify foreign RUN against an existing owned thread returns 404 ERR_PRISM_AG_UI_NOT_FOUND and leaves entries intact.
      const aliceThread = `thread-alice-run-check`;
      const aliceRun = await handler(
        requestFor(
          { kind: "user", id: "alice" },
          {
            threadId: aliceThread,
            runId: "run-check-1",
            messages: [{ id: "mc-1", role: "user", content: "alice private note" }],
          },
        ),
      );
      assert.equal(aliceRun.status, 200);
      await parseSse(aliceRun);
      const before = JSON.stringify(await store.list(aliceThread));
      const bobAttempt = await handler(
        requestFor(
          { kind: "user", id: "bob" },
          {
            threadId: aliceThread,
            runId: "run-check-2",
            messages: [{ id: "mc-2", role: "user", content: "hijack" }],
          },
        ),
      );
      assert.equal(bobAttempt.status, 404);
      const bobPayload = (await bobAttempt.json()) as { error?: { code?: string } };
      assert.equal(bobPayload.error?.code, "ERR_PRISM_AG_UI_NOT_FOUND");
      assert.equal(JSON.stringify(await store.list(aliceThread)), before);
    } finally {
      await handler.close();
      await agent.dispose();
    }
  });
});
