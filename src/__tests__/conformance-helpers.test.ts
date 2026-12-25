import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "bun:test";
import type { AgentEventRecord, RunRecord, SessionEntry, SessionStore, ToolCallRecord, ToolDefinition, UsageRecord } from "../index.js";
import {
  createDefaultCompactor,
  createMemorySessionStore,
  createMemoryToolEffectStore,
  createToolRegistry,
  SESSION_APPEND_CONFLICT_CODE,
  SessionAppendConflictError,
} from "../index.js";
import { entriesInScope, sessionStoreCapabilities } from "../session-stores.js";
import { assertCompactorConforms } from "../testing/compaction-conformance.js";
import { assertRunLedgerConforms, runRunLedgerConformance } from "../testing/run-ledger-conformance.js";
import { storeConformance } from "../testing/store-conformance.js";
import { assertToolBlocked, assertToolDispatchConforms } from "../testing/tool-conformance.js";
import { assertToolEffectStoreConforms } from "../testing/tool-effect-store-conformance.js";

void describe("store conformance helper", () => {
  it("memory_store_passes_store_conformance", async () => {
    await storeConformance(createMemorySessionStore);
  });

  it("conforms against a custom store that implements readBranchPath", async () => {
    await storeConformance(customStore);
  });

  it("rejects a store that silently accepts duplicate entry ids", async () => {
    await assert.rejects(() => storeConformance(lenientStore), /\[append-and-read\].*store must reject a duplicate entry id/);
  });

  it("rejects a store that ignores a missing expectedParentId", async () => {
    await assert.rejects(
      () => storeConformance(noConflictStore),
      /\[append-and-read\].*store must throw SessionAppendConflictError when expectedParentId does not exist/,
    );
  });

  it("store_conformance_fails_a_store_that_leaks_a_foreign_session", async () => {
    await assert.rejects(() => storeConformance(leakingStore), /\[list-and-delete\].*outside the scope/);
  });

  it("owner_scope_leg_fails_when_owner_columns_are_unwritten", async () => {
    // The pre-0.15.0 SQLite shape (plan 246 Task 1): scoped search reads an owner index that only
    // `appendSession` fills, so kernel-stamped sessions are invisible to a tenant-scoped search.
    const unwrittenOwnerIndex = () => {
      const store = createMemorySessionStore();
      const owners = new Map<string, string>();
      const search = store.searchSessions!.bind(store);
      return {
        ...store,
        append: store.append.bind(store),
        list: store.list.bind(store),
        appendSession: (session: { id: string; tenantId?: string }) => {
          if (session.tenantId) owners.set(session.id, session.tenantId);
        },
        async searchSessions(query: Parameters<typeof search>[0]) {
          const { tenantId, ...rest } = query;
          const page = await search(rest);
          return tenantId === undefined ? page : { items: page.items.filter((hit) => owners.get(hit.sessionId) === tenantId) };
        },
      } as SessionStore;
    };
    await assert.rejects(() => storeConformance(unwrittenOwnerIndex), /\[owner-scope\].*searchSessions/);
  });

  it("store_conformance_fails_a_store_that_drops_package_state_on_reopen", async () => {
    await assert.rejects(
      () => storeConformance(createMemorySessionStore, { reopen: createMemorySessionStore }),
      /\[restart\].*did not survive reopen/,
    );
  });

  it("store_conformance_fails_a_store_that_drops_appended_records", async () => {
    await assert.rejects(() => storeConformance(dropsLogStore), /\[package-state-log\]/);
  });

  it("missing_capability_leg_expects_unsupported_error", async () => {
    // A store without the optional methods passes: each missing-capability leg asserts the error.
    await storeConformance(customStore);
    // A store that implements a capability it does not claim fails the leg instead of skipping it.
    await assert.rejects(() => storeConformance(createMemorySessionStore, { capabilities: [] }), /\[search\]/);
  });

  it("tool_results_leg_skips_a_store_without_the_capability", async () => {
    const without = () => {
      const { putToolResult: _put, readToolResult: _read, ...store } = createMemorySessionStore();
      return store;
    };
    assert.equal(sessionStoreCapabilities(without()).includes("toolResults"), false);
    await storeConformance(without);
  });

  it("store_conformance_rejects_half_of_the_tool_results_capability", async () => {
    const half = () => ({ ...createMemorySessionStore(), readToolResult: undefined });
    assert.equal(sessionStoreCapabilities(half()).includes("toolResults"), false);
    await assert.rejects(() => storeConformance(half), /\[capabilities\].*putToolResult and readToolResult/);
    await assert.rejects(() => storeConformance(customStore, { capabilities: ["toolResults"] }), /\[capabilities\].*claims toolResults/);
  });

  it("tool_results_leg_fails_a_store_that_reads_across_sessions", async () => {
    await assert.rejects(
      () => storeConformance(() => looseResults((row, input) => row.ref === input.ref)),
      /\[tool-results\].*another session/,
    );
  });

  it("tool_results_leg_fails_a_store_that_ignores_the_owner_on_read", async () => {
    await assert.rejects(
      () => storeConformance(() => looseResults((row, input) => row.ref === input.ref && row.sessionId === input.sessionId)),
      /\[tool-results\].*another owner/,
    );
  });

  it("tool_results_leg_accepts_a_store_that_checks_every_owner_field_of_every_entry", async () => {
    await storeConformance(() => scopedResults(entriesInScope));
  });

  for (const field of ["accountId", "userId"] as const) {
    it(`tool_results_leg_fails_a_store_that_ignores_${field}`, async () => {
      const inScope: ScopeCheck = (entries, scope) => entriesInScope(entries, { ...scope, [field]: undefined });
      await assert.rejects(() => storeConformance(() => scopedResults(inScope)), new RegExp(`\\[tool-results\\].*${field}`));
      await assert.rejects(
        () => storeConformance(() => scopedResults(entriesInScope, inScope)),
        new RegExp(`\\[tool-results\\].*${field}`),
      );
    });
  }

  it("tool_results_leg_fails_a_store_that_does_not_check_every_entry", async () => {
    const checks: ScopeCheck[] = [
      (entries, scope) => entriesInScope(entries.slice(0, 1), scope),
      (entries, scope) => entriesInScope(entries.slice(-1), scope),
      (entries, scope) => entries.some((entry) => entriesInScope([entry], scope)),
    ];
    for (const inScope of checks) {
      await assert.rejects(() => storeConformance(() => scopedResults(inScope)), /\[tool-results\].*putToolResult.*two owners/);
      await assert.rejects(
        () => storeConformance(() => scopedResults(entriesInScope, inScope)),
        /\[tool-results\].*readToolResult.*two owners/,
      );
    }
  });

  it("tool_results_leg_fails_a_store_that_overwrites_a_ref", async () => {
    await assert.rejects(
      () =>
        storeConformance(() => {
          const inner = createMemorySessionStore();
          const seen = new Set<string>();
          return {
            ...inner,
            async putToolResult(input) {
              const key = `${input.sessionId}/${input.ref}`;
              if (seen.has(key)) return;
              await inner.putToolResult?.(input);
              seen.add(key);
            },
          };
        }),
      /\[tool-results\].*second put/,
    );
  });

  it("tool_results_leg_fails_a_store_that_keeps_results_after_delete", async () => {
    await assert.rejects(
      () =>
        storeConformance(() => {
          const inner = createMemorySessionStore();
          const kept = new Map<string, string>();
          return {
            ...inner,
            async putToolResult(input) {
              await inner.putToolResult?.(input);
              kept.set(`${input.sessionId}/${input.ref}`, input.body);
            },
            async readToolResult(input) {
              const present = await inner.readToolResult?.(input);
              if (present !== undefined) return present;
              const entries = await inner.list(input.sessionId);
              const visible = entries.length > 0 && entriesInScope(entries, input.ownership);
              return visible ? kept.get(`${input.sessionId}/${input.ref}`) : undefined;
            },
          };
        }),
      /\[tool-results\].*deleted/,
    );
  });

  it("the testing root exports storeConformance and the old subpath is gone", async () => {
    const testing = await import("../testing/index.js");
    assert.equal(typeof testing.storeConformance, "function");
    assert.ok(testing.STORE_CONFORMANCE_STEPS.includes("restart"));
    assert.ok(testing.STORE_CONFORMANCE_STEPS.includes("package-state-log"));
    assert.ok(testing.STORE_CONFORMANCE_STEPS.includes("principal-isolation"));
    assert.ok(testing.STORE_CONFORMANCE_STEPS.includes("tool-results"));
    const pkg = JSON.parse(readFileSync("package.json", "utf8"));
    assert.equal(pkg.exports["./testing/session-store-conformance"], undefined);
  });

  it("supports concurrent parent append when enabled", async () => {
    await storeConformance(createMemorySessionStore, { exerciseConcurrentParentAppend: true });
  });

  it("storeConformance reopens a durable shared backing store", async () => {
    const backing = createMemorySessionStore();
    await storeConformance(() => backing, {
      sessionId: "reopen-shared",
      otherSessionId: "reopen-shared-other",
      reopen: () => backing,
    });
  });
});

void describe("run-ledger conformance helper", () => {
  it("conforms against an in-memory ledger with read callbacks", async () => {
    const state = createMemoryLedger();
    await assertRunLedgerConforms({
      ledger: state.ledger,
      readRuns: () => state.runs,
      readEvents: () => state.events,
      readToolCalls: () => state.toolCalls,
      readUsage: () => state.usage,
    });
  });

  it("runRunLedgerConformance survives factory reopen against shared state", async () => {
    const state = createMemoryLedger();
    await runRunLedgerConformance(
      () => ({
        ledger: state.ledger,
        readRuns: () => state.runs,
        readEvents: () => state.events,
      }),
      { exerciseReopen: true, sessionId: "ledger-reopen" },
    );
  });

  it("testing/run-ledger-conformance subpath is exported", () => {
    const pkg = JSON.parse(readFileSync("package.json", "utf8"));
    assert.ok(pkg.exports["./testing/run-ledger-conformance"]);
  });

  it("testing/persistence-schema subpath is not a kernel export", () => {
    const pkg = JSON.parse(readFileSync("package.json", "utf8"));
    assert.equal(pkg.exports["./testing/persistence-schema"], undefined);
    assert.equal(pkg.exports["./testing/feedback"], undefined);
  });
});

function createMemoryLedger() {
  const runs: RunRecord[] = [];
  const events: AgentEventRecord[] = [];
  const toolCalls: ToolCallRecord[] = [];
  const usage: UsageRecord[] = [];
  return {
    runs,
    events,
    toolCalls,
    usage,
    ledger: {
      appendRun: async (record: RunRecord) => {
        runs.push(record);
      },
      appendEvent: async (record: AgentEventRecord) => {
        events.push(record);
      },
      appendToolCall: async (record: ToolCallRecord) => {
        toolCalls.push(record);
      },
      appendUsage: async (record: UsageRecord) => {
        usage.push(record);
      },
    },
  };
}

void describe("compaction conformance helper", () => {
  it("conforms against the default strategy with secret redaction", async () => {
    const strategy = createDefaultCompactor({ keepRecentEntries: 1, secrets: ["secret-value"] });
    const { summary } = await assertCompactorConforms(strategy, { secrets: ["secret-value"] });
    assert.ok(summary.length > 0);
    assert.equal(summary.includes("secret-value"), false);
  });

  it("rejects a strategy that leaks a secret into the summary", async () => {
    const leaking = {
      name: "leaking",
      compact: () => ({ summary: "leaked secret-value" }),
    };
    await assert.rejects(() => assertCompactorConforms(leaking, { secrets: ["secret-value"] }), /leaked a secret into the summary/);
  });

  it("rejects a strategy that returns an empty summary", async () => {
    const empty = { name: "empty", compact: () => ({ summary: "" }) };
    await assert.rejects(() => assertCompactorConforms(empty), /non-empty string summary/);
  });

  it("testing/compaction-conformance subpath is exported", () => {
    const pkg = JSON.parse(readFileSync("package.json", "utf8"));
    assert.ok(pkg.exports["./testing/compaction-conformance"]);
  });
});

void describe("tool-effect-store conformance helper", () => {
  it("conforms against the core memory store", async () => {
    await assertToolEffectStoreConforms(() => createMemoryToolEffectStore());
  });

  it("testing/tool-effect-store-conformance subpath is exported", () => {
    const pkg = JSON.parse(readFileSync("package.json", "utf8"));
    assert.ok(pkg.exports["./testing/tool-effect-store-conformance"]);
  });
});

void describe("tool conformance helper", () => {
  const echo: ToolDefinition = {
    name: "echo",
    execute: (args, context) => ({ toolCallId: context.toolCallId, name: "echo", value: args }),
  };

  it("conforms against the full blocked-reason matrix and success path", async () => {
    await assertToolDispatchConforms(createToolRegistry(), { tool: echo, validArgs: { msg: "hi" } });
  });

  it("assertToolBlocked rejects when a call is not blocked", async () => {
    await assert.rejects(
      () =>
        assertToolBlocked(
          { call: { type: "tool_call", id: "c", name: "echo", arguments: {} }, registry: createToolRegistry([echo]) },
          "unknown_tool",
        ),
      /none was emitted/,
    );
  });

  it("rejects a tool whose valid call does not execute", async () => {
    // A tool that throws on execute surfaces as tool_execution_error with an error
    // result, so the success-path assertion fails.
    const throwing: ToolDefinition = {
      name: "boom",
      execute: () => {
        throw new Error("boom");
      },
    };
    await assert.rejects(
      () => assertToolDispatchConforms(createToolRegistry(), { tool: throwing, validArgs: {} }),
      /Valid tool call was not executed/,
    );
  });

  it("testing/tool-conformance subpath is exported", () => {
    const pkg = JSON.parse(readFileSync("package.json", "utf8"));
    assert.ok(pkg.exports["./testing/tool-conformance"]);
  });
});

// A minimal custom SessionStore implementing readBranchPath for the branch-read
// conformance probe. Mirrors the external-app reference pattern and satisfies
// the full adapter contract (duplicate-id, expectedParentId, idempotency).
function customStore(): SessionStore {
  const byId = new Map<string, SessionEntry>();
  const bySession = new Map<string, SessionEntry[]>();
  const idempotencySeen = new Set<string>();
  return {
    async append(entry, options) {
      options?.signal?.throwIfAborted();
      if (byId.has(entry.id)) throw new Error(`Duplicate session entry id: ${entry.id}`);
      if (options?.expectedParentId && !byId.has(options.expectedParentId)) {
        throw new SessionAppendConflictError({ code: SESSION_APPEND_CONFLICT_CODE, expectedParentId: options.expectedParentId });
      }
      if (options?.idempotencyKey) {
        const dedup = `${entry.sessionId}\u0000${options.idempotencyKey}\u0000${options.expectedParentId ?? ""}`;
        if (idempotencySeen.has(dedup))
          throw new SessionAppendConflictError({ code: SESSION_APPEND_CONFLICT_CODE, idempotencyDuplicate: true });
        idempotencySeen.add(dedup);
      }
      byId.set(entry.id, entry);
      (bySession.get(entry.sessionId) ?? bySession.set(entry.sessionId, []).get(entry.sessionId)!)!.push(entry);
    },
    async list(sessionId) {
      return [...(bySession.get(sessionId) ?? [])];
    },
    async get(id) {
      return byId.get(id);
    },
    async readBranchPath(query) {
      const chain: SessionEntry[] = [];
      let cursor: string | undefined = query.leafId ?? bySession.get(query.sessionId)?.at(-1)?.id;
      while (cursor) {
        const entry = byId.get(cursor);
        if (!entry || entry.sessionId !== query.sessionId) break;
        chain.unshift(entry);
        cursor = entry.parentId;
      }
      return { items: chain };
    },
  };
}

// A broken store that accepts duplicate ids — conformance must reject it.
function lenientStore(): SessionStore {
  const bySession = new Map<string, SessionEntry[]>();
  return {
    async append(entry) {
      (bySession.get(entry.sessionId) ?? bySession.set(entry.sessionId, []).get(entry.sessionId)!)!.push(entry);
    },
    async list(sessionId) {
      return [...(bySession.get(sessionId) ?? [])];
    },
  };
}

interface StoredResult {
  readonly ref: string;
  readonly sessionId: string;
  readonly body: string;
}

// A memory store whose tool-result read finds a row by `matches` alone and checks nothing else.
function looseResults(matches: (row: StoredResult, input: { readonly ref: string; readonly sessionId: string }) => boolean): SessionStore {
  const inner = createMemorySessionStore();
  const rows: StoredResult[] = [];
  return {
    ...inner,
    async putToolResult(input) {
      await inner.putToolResult?.(input);
      rows.push(input);
    },
    readToolResult: async (input) => rows.find((row) => matches(row, input))?.body,
  };
}

type ScopeCheck = typeof entriesInScope;

// A store whose tool results are correct but for the owner checks it is given.
function scopedResults(putInScope: ScopeCheck, readInScope: ScopeCheck = putInScope): SessionStore {
  const inner = createMemorySessionStore();
  const bodies = new Map<string, Map<string, string>>();
  const visible = async (sessionId: string, inScope: ScopeCheck, ownership: Parameters<ScopeCheck>[1]) => {
    const entries = await inner.list(sessionId);
    return entries.length > 0 && inScope(entries, ownership);
  };
  return {
    ...inner,
    async deleteSession(sessionId, scope) {
      const deleted = (await inner.deleteSession?.(sessionId, scope)) ?? false;
      if (deleted) bodies.delete(sessionId);
      return deleted;
    },
    async putToolResult({ ref, sessionId, body, ownership }) {
      const results = bodies.get(sessionId) ?? new Map<string, string>();
      if (!(await visible(sessionId, putInScope, ownership)) || results.has(ref)) throw new Error("refused");
      bodies.set(sessionId, results.set(ref, body));
    },
    async readToolResult({ ref, sessionId, ownership }) {
      return (await visible(sessionId, readInScope, ownership)) ? bodies.get(sessionId)?.get(ref) : undefined;
    },
  };
}

// A broken store that drops appended package_state records — conformance must reject it.
function dropsLogStore(): SessionStore {
  const inner = createMemorySessionStore();
  return {
    ...inner,
    async list(sessionId) {
      return (await inner.list(sessionId)).filter(
        (entry) => (entry as { readonly data?: { readonly op?: unknown } }).data?.op !== "append",
      );
    },
  };
}

// A broken store whose `listSessions` ignores the ownership scope — conformance must reject it.
function leakingStore(): SessionStore {
  const inner = createMemorySessionStore();
  return {
    ...inner,
    async listSessions(query) {
      return inner.listSessions!({ limit: query.limit ?? 20 });
    },
  };
}

// A broken store that ignores expectedParentId conflicts — conformance must reject it.
function noConflictStore(): SessionStore {
  const byId = new Map<string, SessionEntry>();
  const bySession = new Map<string, SessionEntry[]>();
  return {
    async append(entry) {
      if (byId.has(entry.id)) throw new Error(`Duplicate session entry id: ${entry.id}`);
      byId.set(entry.id, entry);
      (bySession.get(entry.sessionId) ?? bySession.set(entry.sessionId, []).get(entry.sessionId)!)!.push(entry);
    },
    async list(sessionId) {
      return [...(bySession.get(sessionId) ?? [])];
    },
  };
}
