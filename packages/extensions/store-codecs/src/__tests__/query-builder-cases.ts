// Plan 261 Task 15: one query object per shared builder, rendered for both dialects by query-builders.test.ts.
// Every value is a distinctive string or number, so a test can check that none reaches the SQL text.
import type { ResolvedSessionSearchQuery } from "@arnilo/prism";
import { resolveSessionQueryLimits, resolveSessionSearchQuery } from "@arnilo/prism";
import { type SqlParams, type StoreDialect, sqlParams } from "../dialect.js";
import { encodeKeysetCursor } from "../entry-cursor.js";
import {
  agentEventQuery,
  type BoundSql,
  evaluationQuery,
  experimentReportQuery,
  migrationQuery,
  retentionPolicyQuery,
  runFeedbackDeleteSql,
  runFeedbackQuery,
  runFeedbackRunSql,
  runQuery,
  type StoreTables,
  sessionEntryQuery,
  sessionListQuery,
  sessionRecordQuery,
  sessionSearchTail,
  toolCallQuery,
  usageQuery,
} from "../query-builders.js";

const cursor = encodeKeysetCursor("2026-01-01T00:00:00.000Z", "v-cursor-id");
const limits = resolveSessionQueryLimits();
const MAX = 500;

/** Each case renders one builder over one query object. */
export const BUILDER_CASES: readonly (readonly [string, (dialect: StoreDialect, tables: StoreTables) => BoundSql])[] = [
  ["evaluation, no owner", (d, t) => evaluationQuery(d, t, {})],
  [
    "evaluation, every filter",
    (d, t) =>
      evaluationQuery(d, t, {
        tenantId: "v-tenant",
        accountId: "v-account",
        id: "v-id",
        scorerId: "v-scorer",
        sessionId: "v-session",
        runId: "v-run",
        experimentId: "v-experiment",
        datasetId: "v-dataset",
        itemId: "v-item",
        status: ["scored", "failed"],
        cursor,
        order: "desc",
        limit: 5,
      }),
  ],
  [
    "experiment report, manifest match",
    (d, t) =>
      experimentReportQuery(d, t, {
        tenantId: "v-tenant",
        datasetId: "v-dataset",
        datasetVersion: "v-version",
        datasetContentHash: "v-hash",
        manifestMatch: { model: "v-model", promptId: undefined },
        cursor,
      }),
  ],
  [
    "run feedback, every filter",
    (d, t) =>
      runFeedbackQuery(
        d,
        t,
        {
          tenantId: "v-tenant",
          userId: "v-user",
          runId: "v-run",
          sessionId: "v-session",
          traceId: "v-trace",
          rating: 1,
          scorerId: "v-scorer",
          evaluationId: "v-evaluation",
          tag: "v-tag",
          fromCreatedAt: "v-from",
          toCreatedAt: "v-to",
          cursor,
          order: "desc",
          limit: 7,
        },
        MAX,
      ),
  ],
  ["run feedback run lookup", (d, t) => ({ sql: runFeedbackRunSql(d, t), params: ["v-run", "v-tenant", null, null] })],
  ["run feedback delete", (d, t) => ({ sql: runFeedbackDeleteSql(d, t), params: ["v-id", "v-tenant", null, null] })],
  [
    "session records",
    (d, t) => sessionRecordQuery(d, t, { id: "v-id", metadataKey: "title", tenantId: "v-tenant", cursor, limit: 4 }, MAX),
  ],
  [
    "entries, every filter",
    (d, t) =>
      sessionEntryQuery(
        d,
        t,
        {
          sessionId: "v-session",
          runId: "v-run",
          parentId: "v-parent",
          kind: ["message", "label"],
          fromTimestamp: "v-from",
          toTimestamp: "v-to",
          tenantId: "v-tenant",
          userId: "v-user",
          cursor,
          order: "desc",
          limit: 9,
        },
        MAX,
      ),
  ],
  ["entries, one kind", (d, t) => sessionEntryQuery(d, t, { kind: "message" }, MAX)],
  ["entries, no kind", (d, t) => sessionEntryQuery(d, t, { kind: [] }, MAX)],
  [
    "entries, branch",
    (d, t) =>
      sessionEntryQuery(d, t, { sessionId: "v-session", leafId: "v-leaf", tenantId: "v-tenant", accountId: "v-account", cursor }, MAX),
  ],
  [
    "runs",
    (d, t) =>
      runQuery(
        d,
        t,
        {
          sessionId: "v-session",
          traceId: "v-trace",
          branchId: "v-branch",
          status: ["succeeded", "failed"],
          tenantId: "v-tenant",
          cursor,
        },
        MAX,
      ),
  ],
  [
    "events",
    (d, t) =>
      agentEventQuery(
        d,
        t,
        { sessionId: "v-session", runId: "v-run", type: ["run.started"], accountId: "v-account", order: "desc", cursor },
        MAX,
      ),
  ],
  ["tool calls", (d, t) => toolCallQuery(d, t, { sessionId: "v-session", runId: "v-run", name: "v-name", limit: 2 }, MAX)],
  [
    "usage",
    (d, t) =>
      usageQuery(d, t, { sessionId: "v-session", runId: "v-run", scope: "provider_turn", turn: 3, attempt: 4, userId: "v-user" }, MAX),
  ],
  ["retention policies", (d, t) => retentionPolicyQuery(d, t, { name: "v-name", cursor }, MAX)],
  ["migrations", (d, t) => migrationQuery(d, t, { name: "v-name", version: "v-version" }, MAX)],
  [
    "session list",
    (d, t) =>
      sessionListQuery(d, t, { tenantId: "v-tenant", userId: "v-user", agentId: "v-agent", cursor, order: "asc", limit: 5 }, limits),
  ],
  [
    "session search tail",
    (d, t) => {
      const q: ResolvedSessionSearchQuery = resolveSessionSearchQuery(
        {
          tenantId: "v-tenant",
          agentId: "v-agent",
          workspaceRoot: "v-root",
          fromUpdatedAt: "v-from",
          toUpdatedAt: "v-to",
          label: "v-label",
          summary: "v-summary",
          provider: "v-provider",
          model: "v-model",
          kind: ["message", "label"],
          cursor,
          order: "asc",
          limit: 3,
        },
        limits,
      );
      const params: SqlParams = sqlParams(d);
      return { sql: sessionSearchTail(params, t, q), params: params.values };
    },
  ],
];
