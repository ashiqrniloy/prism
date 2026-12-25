// Plan 261 Task 15: the query parity both SQL stores run through the shared builders. One fixture, one list of
// queries, one expected id list per query; the SQLite leg runs in parity.test.ts and the live Postgres leg in
// store-postgres/src/__tests__/postgres-integration.test.ts. Each query also pages with `limit: 1` and must
// visit the same ids in the same order, so cursors agree too.
import assert from "node:assert/strict";
import type {
  AgentEventRecord,
  EvaluationRecord,
  ExperimentReportRecord,
  PersistencePage,
  ProductionPersistenceStore,
  RunFeedbackStore,
  RunLedger,
  RunRecord,
  SessionEntry,
  SessionStore,
  ToolCallRecord,
  UsageRecord,
} from "@arnilo/prism";

export type BuilderParityStore = SessionStore &
  RunLedger &
  ProductionPersistenceStore & {
    readonly evaluations: {
      append(record: EvaluationRecord): Promise<void>;
      query(query: object): Promise<PersistencePage<{ id: string }>>;
    };
    readonly experiments: {
      append(record: ExperimentReportRecord): Promise<void>;
      query(query: object): Promise<PersistencePage<{ id: string }>>;
    };
    readonly feedback: RunFeedbackStore;
    listSessions(query: object): Promise<PersistencePage<{ sessionId: string }>>;
  };

const A = { tenantId: "tenant-a", userId: "user-a" } as const;
const B = { tenantId: "tenant-b", userId: "user-b" } as const;
const at = (second: number) => `2026-03-01T00:00:${String(second).padStart(2, "0")}.000Z`;

function entry(id: string, sessionId: string, second: number, owner: typeof A | typeof B, extra: Partial<SessionEntry> = {}): SessionEntry {
  return {
    id,
    sessionId,
    timestamp: at(second),
    kind: "message",
    message: { role: "user", content: [{ type: "text", text: `note ${id}` }] },
    metadata: { ...owner },
    ...extra,
  } as SessionEntry;
}

/** Entries are appended in this order (so `s1` is listed before `s2` by last activity), then the ledger rows. */
async function seed(store: BuilderParityStore): Promise<void> {
  await store.append(entry("e1", "s1", 1, A));
  await store.append(entry("e2", "s1", 2, A, { parentId: "e1", kind: "label", label: "release-check", message: undefined }), {
    expectedParentId: "e1",
  });
  await store.append(
    entry("e3", "s1", 3, A, {
      parentId: "e2",
      message: { role: "assistant", content: [{ type: "text", text: "the deploy pipeline is green" }] },
    }),
    { expectedParentId: "e2" },
  );
  await store.append(entry("f1", "s2", 4, A));
  await store.append(entry("g1", "s3", 5, B));
  const run = (id: string, sessionId: string, second: number, status: RunRecord["status"], owner: typeof A | typeof B): RunRecord => ({
    id,
    sessionId,
    status,
    startedAt: at(second),
    provider: "mock",
    model: { provider: "mock", model: id === "r3" ? "other" : "demo" },
    ...owner,
  });
  await store.appendRun(run("r1", "s1", 1, "succeeded", A));
  await store.appendRun(run("r2", "s1", 2, "failed", A));
  await store.appendRun(run("r3", "s3", 3, "succeeded", B));
  const event = (id: string, runId: string, second: number, type: AgentEventRecord["type"]): AgentEventRecord => ({
    id,
    sessionId: "s1",
    runId,
    type,
    timestamp: at(second),
    event: { type, sessionId: "s1", runId } as AgentEventRecord["event"],
    redacted: false,
    ...A,
  });
  await store.appendEvent(event("ev1", "r1", 1, "run.started"));
  await store.appendEvent(event("ev2", "r1", 2, "turn.started"));
  await store.appendEvent(event("ev3", "r2", 3, "run.started"));
  const tool = (id: string, name: string, second: number): ToolCallRecord => ({
    id,
    sessionId: "s1",
    runId: "r1",
    toolCallId: `call-${id}`,
    name,
    arguments: {},
    status: "finished",
    startedAt: at(second),
    redacted: false,
    ...A,
  });
  await store.appendToolCall(tool("t1", "bash", 1));
  await store.appendToolCall(tool("t2", "read", 2));
  await store.appendToolCall(tool("t3", "bash", 3));
  const usage = (id: string, turn: number, second: number): UsageRecord => ({
    id,
    sessionId: "s1",
    runId: "r1",
    scope: "provider_turn",
    turn,
    attempt: 1,
    usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
    recordedAt: at(second),
    ...A,
  });
  await store.appendUsage(usage("u1", 1, 1));
  await store.appendUsage(usage("u2", 2, 2));
  const evaluation = (id: string, second: number, status: EvaluationRecord["status"], owner?: typeof A): EvaluationRecord => ({
    ...owner,
    id,
    scorerId: "quality",
    status,
    score: 0.5,
    sampled: true,
    createdAt: at(second),
  });
  await store.evaluations.append(evaluation("x1", 1, "scored", A));
  await store.evaluations.append(evaluation("x2", 2, "failed", A));
  await store.evaluations.append(evaluation("x3", 3, "scored"));
  const report = (id: string, second: number, model: string): ExperimentReportRecord => ({
    ...A,
    id,
    datasetId: "data",
    createdAt: at(second),
    manifest: { runtimeRevision: "r1", datasetVersion: "v1", model },
    aggregate: { itemCount: 1, scoredCount: 1, skippedCount: 0, failedCount: 0, scorers: {} },
    itemMeans: {},
  });
  await store.experiments.append(report("p1", 1, "m1"));
  await store.experiments.append(report("p2", 2, "m2"));
  await store.experiments.append(report("p3", 3, "m1"));
  await store.feedback.append({ ...A, id: "fb1", runId: "r1", tags: ["good"], createdAt: at(1) });
  await store.feedback.append({ ...A, id: "fb2", runId: "r1", tags: ["bad"], createdAt: at(2) });
  await store.feedback.append({ ...A, id: "fb3", runId: "r2", tags: ["good"], createdAt: at(3) });
}

/** Not for a store that searches labels only. */
const BODY_SEARCH = "sessions searched by text";

type Pager = (store: BuilderParityStore, page: { limit?: number; cursor?: string }) => Promise<PersistencePage<unknown>>;

/** Each case: a query (paged by the harness) and the ids it returns, in order. */
export const BUILDER_PARITY_CASES: readonly { readonly name: string; readonly run: Pager; readonly ids: readonly string[] }[] = [
  { name: "entries by session", run: (s, p) => s.queryEntries!({ sessionId: "s1", ...p }), ids: ["e1", "e2", "e3"] },
  { name: "entries newest first", run: (s, p) => s.queryEntries!({ order: "desc", ...p }), ids: ["g1", "f1", "e3", "e2", "e1"] },
  {
    name: "entries in a tenant, one kind",
    run: (s, p) => s.queryEntries!({ tenantId: "tenant-a", kind: "message", ...p }),
    ids: ["e1", "e3", "f1"],
  },
  { name: "entries on a branch", run: (s, p) => s.queryEntries!({ sessionId: "s1", leafId: "e2", ...p }), ids: ["e1", "e2"] },
  {
    name: "entries on a foreign branch",
    run: (s, p) => s.queryEntries!({ sessionId: "s1", leafId: "e3", tenantId: "tenant-b", ...p }),
    ids: [],
  },
  { name: "runs by status", run: (s, p) => s.queryRuns!({ status: ["succeeded"], ...p }), ids: ["r1", "r3"] },
  { name: "runs in a tenant", run: (s, p) => s.queryRuns!({ tenantId: "tenant-a", ...p }), ids: ["r1", "r2"] },
  { name: "events by type", run: (s, p) => s.queryEvents!({ sessionId: "s1", type: ["run.started"], ...p }), ids: ["ev1", "ev3"] },
  { name: "events by run, newest first", run: (s, p) => s.queryEvents!({ runId: "r1", order: "desc", ...p }), ids: ["ev2", "ev1"] },
  { name: "tool calls by name", run: (s, p) => s.queryToolCalls!({ name: "bash", ...p }), ids: ["t1", "t3"] },
  { name: "usage by turn", run: (s, p) => s.queryUsage!({ sessionId: "s1", turn: 2, ...p }), ids: ["u2"] },
  { name: "session records in a tenant", run: (s, p) => s.querySessions!({ tenantId: "tenant-a", ...p }), ids: ["s1", "s2"] },
  { name: "evaluations in a tenant", run: (s, p) => s.evaluations.query({ ...A, ...p }), ids: ["x1", "x2"] },
  { name: "evaluations with no owner", run: (s, p) => s.evaluations.query({ ...p }), ids: ["x3"] },
  { name: "evaluations by status", run: (s, p) => s.evaluations.query({ ...A, status: "scored", ...p }), ids: ["x1"] },
  {
    name: "experiments by manifest",
    run: (s, p) => s.experiments.query({ ...A, manifestMatch: { model: "m1" }, ...p }),
    ids: ["p1", "p3"],
  },
  { name: "feedback by tag", run: (s, p) => s.feedback.query({ ...A, tag: "good", ...p }), ids: ["fb1", "fb3"] },
  {
    name: "feedback by run, newest first",
    run: (s, p) => s.feedback.query({ ...A, runId: "r1", order: "desc", ...p }),
    ids: ["fb2", "fb1"],
  },
  { name: "sessions listed in a tenant", run: (s, p) => s.listSessions({ ...A, ...p }), ids: ["s2", "s1"] },
  { name: "sessions listed oldest first", run: (s, p) => s.listSessions({ order: "asc", ...p }), ids: ["s1", "s2", "s3"] },
  { name: BODY_SEARCH, run: (s, p) => s.searchSessions!({ query: "pipeline", ...p }), ids: ["s1"] },
  { name: "sessions searched by kind", run: (s, p) => s.searchSessions!({ kind: ["label"], ...p }), ids: ["s1"] },
  { name: "sessions searched by label", run: (s, p) => s.searchSessions!({ label: "release", ...p }), ids: ["s1"] },
  { name: "sessions searched by model", run: (s, p) => s.searchSessions!({ model: "other", ...p }), ids: ["s3"] },
  {
    name: "sessions searched in a tenant",
    run: (s, p) => s.searchSessions!({ tenantId: "tenant-a", order: "asc", ...p }),
    ids: ["s1", "s2"],
  },
];

function idOf(item: unknown): string {
  const record = item as { id?: string; sessionId?: string };
  return String(record.id ?? record.sessionId);
}

/** Seeds an empty store and checks every case, whole and one row per page. */
export async function assertStoresAgreeThroughSharedBuilders(store: BuilderParityStore, search: "full" | "labels" = "full"): Promise<void> {
  await seed(store);
  for (const { name, run, ids } of BUILDER_PARITY_CASES) {
    if (search === "labels" && name === BODY_SEARCH) continue;
    const whole = await run(store, {});
    assert.deepEqual(whole.items.map(idOf), ids, name);
    const paged: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await run(store, { limit: 1, cursor });
      paged.push(...page.items.map(idOf));
      cursor = page.nextCursor;
      assert.ok(paged.length <= ids.length, `${name}: the cursor must advance`);
    } while (cursor);
    assert.deepEqual(paged, ids, `${name} (one per page)`);
  }
}
