// The durable event source behavior both SQL stores must have, over the kernel's conformance suite: the tenant tail,
// and retention with legal holds. Add a case here and it runs on both stores.
import assert from "node:assert/strict";
import type { AgentEventEnvelope, AgentEventRecord } from "@arnilo/prism";
import type { PersistenceLifecycleStore, SqlAgentEventSource } from "../index.js";

export interface EventHarness {
  readonly events: SqlAgentEventSource;
  /** Closes the store. */
  close(): unknown;
  readonly lifecycle: Pick<PersistenceLifecycleStore, "putLegalHold">;
  /** The run ledger's own append, which also takes unredacted and owner-less events. */
  appendEvent(record: AgentEventRecord): Promise<void> | void;
}

export const TENANT = "tenant-a";
export const at = (second: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString();
export const code = (suffix: string) => ({ code: `ERR_PRISM_AGENT_EVENT_SOURCE_${suffix}` });

export function tailEvent(id: string, runId: string, extra: Partial<AgentEventRecord> = {}): AgentEventRecord {
  const sessionId = extra.sessionId ?? `session-${runId}`;
  return {
    id,
    tenantId: TENANT,
    sessionId,
    runId,
    type: "run.started",
    timestamp: at(0),
    event: { type: "run.started", sessionId, runId },
    redacted: true,
    ...extra,
  };
}

/** The next `count` events, then the iterator is ended. */
export async function take(tail: AsyncIterable<AgentEventEnvelope>, count: number): Promise<AgentEventEnvelope[]> {
  const items: AgentEventEnvelope[] = [];
  for await (const item of tail) if (items.push(item) === count) break;
  return items;
}

const ids = (items: readonly AgentEventEnvelope[]) => items.map((item) => item.record.id);

/** Every event stored now: the tail is stopped once it has nothing more to read. */
export async function drain(events: SqlAgentEventSource, after?: string): Promise<AgentEventEnvelope[]> {
  const last = await events.append(tailEvent(`drain-${crypto.randomUUID()}`, "drain", { sessionId: "drain" }));
  const items: AgentEventEnvelope[] = [];
  for await (const item of events.tail({ tenantId: TENANT, ...(after === undefined ? {} : { after }) })) {
    if (item.record.id === last.id) break;
    if (!item.record.id.startsWith("drain-")) items.push(item);
  }
  return items;
}

export const EVENT_CASES: readonly (readonly [name: string, run: (harness: EventHarness) => Promise<void>])[] = [
  [
    "tail_spans_runs_in_order_and_resumes",
    async ({ events }) => {
      // Two runs of different users interleave, and `sequence` starts at 1 in each.
      await events.append(tailEvent("1", "a", { userId: "ann" }));
      await events.append(tailEvent("2", "b", { userId: "bob", accountId: "acct" }));
      await events.append(tailEvent("3", "a", { userId: "ann" }));
      const first = await take(events.tail({ tenantId: TENANT, limit: 2 }), 3);
      assert.deepEqual(ids(first), ["1", "2", "3"]);
      assert.deepEqual(
        first.map((item) => item.record.sequence),
        [1, 1, 2],
      );
      const saved = first[1]?.cursor as string;
      // A run that starts after the cursor was saved begins at sequence 1 again and must not be skipped.
      await events.append(tailEvent("4", "c", { timestamp: at(-3600) }));
      await events.append(tailEvent("5", "b", { userId: "bob", accountId: "acct" }));
      assert.deepEqual(ids(await take(events.tail({ tenantId: TENANT, after: saved, limit: 1 }), 3)), ["3", "4", "5"]);
      assert.deepEqual(ids(await take(events.tail({ tenantId: TENANT, after: saved }), 3)), ["3", "4", "5"]);
    },
  ],
  [
    "tail_waits_for_new_events_and_ends_on_abort",
    async ({ events }) => {
      const controller = new AbortController();
      const tail = events.tail({ tenantId: TENANT, signal: controller.signal })[Symbol.asyncIterator]();
      const pending = tail.next();
      await new Promise((resolve) => setTimeout(resolve, 20));
      await events.append(tailEvent("1", "a"));
      assert.equal((await pending).value?.record.id, "1");
      const waiting = tail.next();
      await new Promise((resolve) => setTimeout(resolve, 20));
      controller.abort(new Error("stop the tail"));
      await assert.rejects(waiting, /stop the tail/);
      assert.equal((await tail.next()).done, true);
    },
  ],
  [
    "abort_and_close_end_a_tail_and_a_subscription_in_the_middle_of_a_page",
    async ({ events, close }) => {
      for (const id of ["1", "2", "3", "4"]) await events.append(tailEvent(id, "a"));
      const run = { ownership: { tenantId: TENANT }, sessionId: "session-a", runId: "a" };
      const open = [
        (signal?: AbortSignal) => events.tail({ tenantId: TENANT, signal }),
        (signal?: AbortSignal) => events.subscribe({ ...run, signal }),
      ];
      for (const start of open) {
        const controller = new AbortController();
        const iterator = start(controller.signal)[Symbol.asyncIterator]();
        assert.equal((await iterator.next()).value?.record.id, "1");
        controller.abort(new Error("stop now"));
        await assert.rejects(iterator.next(), /stop now/);
        assert.equal((await iterator.next()).done, true);
      }
      const iterators = open.map((start) => start()[Symbol.asyncIterator]());
      for (const iterator of iterators) assert.equal((await iterator.next()).value?.record.id, "1");
      await close();
      for (const iterator of iterators) await assert.rejects(iterator.next(), code("CLOSED"));
    },
  ],
  [
    "tail_refuses_empty_tenant",
    async ({ events }) => {
      for (const input of [{ tenantId: "" }, {}, { tenantId: 7 }, undefined]) {
        assert.throws(() => events.tail(input as { tenantId: string }), code("INPUT"), JSON.stringify(input));
      }
      for (const limit of [0, 1.5, 1_000_000]) assert.throws(() => events.tail({ tenantId: TENANT, limit }), code("INPUT"));
      // A tenant whose cursor would not fit `maxCursorBytes` fails before its first event.
      assert.throws(() => events.tail({ tenantId: "t".repeat(10_000) }), code("INPUT"));
    },
  ],
  [
    "tail_refuses_a_foreign_or_changed_cursor",
    async ({ events }) => {
      const stored = await events.append(tailEvent("1", "a"));
      const cursor = (await take(events.tail({ tenantId: TENANT }), 1))[0]?.cursor as string;
      const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
      const run = { ownership: { tenantId: TENANT }, sessionId: stored.sessionId, runId: "a" };
      const runCursor = (await events.page(run)).items[0]?.cursor as string;
      assert.throws(() => events.tail({ tenantId: "tenant-b", after: cursor }), code("CURSOR"));
      for (const after of [
        "",
        "x",
        `${cursor}=`,
        runCursor,
        encode(null),
        encode({ v: 1, kind: "tail", tenantId: TENANT, position: -1 }),
        encode({ v: 1, kind: "tail", tenantId: TENANT, position: "1" }),
        encode({ v: 1, kind: "tail", tenantId: TENANT, position: 1, more: true }),
        encode({ v: 2, kind: "tail", tenantId: TENANT, position: 1 }),
        encode({ v: 1, kind: "run", tenantId: TENANT, position: 1 }),
      ]) {
        assert.throws(() => events.tail({ tenantId: TENANT, after }), code("CURSOR"), after);
      }
      await assert.rejects(events.page({ ...run, after: cursor }), code("CURSOR"));
    },
  ],
  [
    "tail_yields_only_redacted_events_of_the_tenant",
    async ({ events, appendEvent }) => {
      const { tenantId: _tenant, ...unowned } = tailEvent("unowned", "a", { redacted: false });
      const { runId: _run, ...runless } = tailEvent("runless", "a", { redacted: false });
      await appendEvent(tailEvent("raw", "a", { redacted: false }));
      await appendEvent(unowned);
      await appendEvent(runless);
      await events.append(tailEvent("other", "b", { tenantId: "tenant-b" }));
      await events.append(tailEvent("mine", "a"));
      assert.deepEqual(ids(await drain(events)), ["mine"]);
    },
  ],
  [
    "tail_resumes_after_its_cursor_row_was_deleted",
    async ({ events }) => {
      for (const [index, id] of ["1", "2", "3", "4"].entries()) await events.append(tailEvent(id, "a", { timestamp: at(index) }));
      const tail = events.tail({ tenantId: TENANT, limit: 1 })[Symbol.asyncIterator]();
      await tail.next();
      const second = (await tail.next()).value as AgentEventEnvelope;
      assert.deepEqual(await events.cleanup({ ownership: { tenantId: TENANT }, before: at(3) }), { deleted: 3, skippedHeld: 0 });
      assert.deepEqual(ids(await take(events.tail({ tenantId: TENANT, after: second.cursor }), 1)), ["4"]);
      // An open tail goes past the deleted rows too.
      assert.equal((await tail.next()).value?.record.id, "4");
      await tail.return?.();
    },
  ],
  [
    "event_retention_skips_and_counts_held_events",
    async ({ events, lifecycle }) => {
      const old = new Date(Date.now() - 40 * 86_400_000).toISOString();
      for (const id of ["1", "2", "3"]) await events.append(tailEvent(id, "a", { timestamp: old }));
      await events.append(tailEvent("4", "held", { timestamp: old }));
      const hold = (resourceKind: "event" | "run", resourceId: string) =>
        lifecycle.putLegalHold({ tenantId: "tenant-other", resourceKind, resourceId, reason: "case" });
      await hold("event", "2");
      await hold("run", "held");
      const ownership = { tenantId: TENANT };
      assert.deepEqual(await events.cleanup({ ownership, before: new Date().toISOString(), limit: 1 }), { deleted: 1, skippedHeld: 2 });
      assert.deepEqual(await events.sweep({ limit: 1 }), { deleted: 1, skippedHeld: 2 });
      assert.deepEqual(ids(await drain(events)), ["2", "4"]);
    },
  ],
];
