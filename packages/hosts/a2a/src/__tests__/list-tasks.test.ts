import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { createMemorySessionStore, type SessionStore } from "@arnilo/prism";
import { type A2AAuthorization, PRISM_DECISIONS_EXTENSION } from "../index.js";
import { approvalAgent, byBearer, call, type Handle, send, serve, textAgent } from "./fixtures.js";

const ids = (reply: { result?: any }): string[] => reply.result.tasks.map((task: { id: string }) => task.id);

async function run(handle: Handle, user = "alice", contextId?: string): Promise<{ id: string; contextId: string }> {
  const reply = await call(handle, "SendMessage", send("hi", contextId ? { contextId } : {}), user);
  assert.equal(reply.error, undefined);
  return reply.result.task;
}

/** Tasks whose statuses are at least one millisecond apart, oldest first. */
async function runInOrder(handle: Handle, count: number): Promise<string[]> {
  const out: string[] = [];
  for (let index = 0; index < count; index += 1) {
    out.push((await run(handle)).id);
    const completed = Date.now();
    // Status timestamps are set at completion; wait so the next task cannot share this millisecond.
    while (Date.now() === completed) await Bun.sleep(1);
  }
  return out;
}

describe("A2A ListTasks", () => {
  it("list_tasks_returns_only_the_callers_tasks", async () => {
    const handle = serve(await textAgent());
    const mine = await run(handle, "alice");
    const theirs = await run(handle, "bob");
    const listed = await call(handle, "ListTasks", {});
    assert.equal(listed.error, undefined);
    assert.deepEqual(ids(listed), [mine.id]);
    assert.equal(listed.result.totalSize, 1);
    assert.equal(listed.result.pageSize, 50);
    assert.equal(listed.result.nextPageToken, "");
    assert.equal("artifacts" in listed.result.tasks[0], false);
    // Another principal's context and an unknown one answer alike.
    const foreign = await call(handle, "ListTasks", { contextId: theirs.contextId });
    const unknown = await call(handle, "ListTasks", { contextId: "ctx-nobody" });
    assert.deepEqual(foreign.result, { tasks: [], nextPageToken: "", pageSize: 50, totalSize: 0 });
    assert.deepEqual(unknown.result, foreign.result);
    await handle.close();
  });

  it("list_tasks_separates_the_scopes_of_one_principal", async () => {
    const handle = serve(await textAgent());
    const acme = await run(handle, "alice/acme", "ctx-acme");
    const globex = await run(handle, "alice/globex", "ctx-globex");
    assert.deepEqual(ids(await call(handle, "ListTasks", {}, "alice/acme")), [acme.id]);
    assert.deepEqual(ids(await call(handle, "ListTasks", {}, "alice/globex")), [globex.id]);
    assert.deepEqual(ids(await call(handle, "ListTasks", { contextId: "ctx-acme" }, "alice/globex")), []);
    assert.equal((await call(handle, "GetTask", { id: acme.id }, "alice/globex")).error?.code, -32001);
    assert.equal((await call(handle, "SendMessage", send("hi", { contextId: "ctx-acme" }), "alice/globex")).error?.code, -32001);
    await handle.close();
  });

  it("list_tasks_includes_a_suspended_task_recovered_by_context", async () => {
    const store = createMemorySessionStore();
    const turns = { n: 0 };
    const first = serve(await approvalAgent(store, turns));
    const task = await run(first, "alice", "ctx-s");
    await first.close();

    const second = serve(await approvalAgent(store, turns));
    assert.deepEqual(ids(await call(second, "ListTasks", {})), [], "without its context the task is not known");
    const listed = await call(second, "ListTasks", { contextId: "ctx-s", status: "TASK_STATE_INPUT_REQUIRED" });
    assert.deepEqual(ids(listed), [task.id]);
    assert.equal(listed.result.tasks[0].status.message.parts[0].data.toolName, "publish_draft");
    assert.deepEqual(ids(await call(second, "ListTasks", { contextId: "ctx-s" }, "bob")), []);
    // Once a lookup registered it, it is listed once, with the same timestamp.
    const got = await call(second, "GetTask", { id: task.id });
    assert.equal(got.result.status.timestamp, listed.result.tasks[0].status.timestamp);
    assert.deepEqual(ids(await call(second, "ListTasks", { contextId: "ctx-s" })), [task.id]);
    await second.close();
  });

  it("a_recovered_task_stays_with_the_principal_that_started_it_in_a_shared_scope", async () => {
    const shared = ({ request }: { request: Request }): A2AAuthorization | false => {
      const who = byBearer({ request });
      return who ? { principal: who.principal, ownership: { tenantId: "acme" } } : false;
    };
    const store = createMemorySessionStore();
    const turns = { n: 0 };
    const first = serve(await approvalAgent(store, turns), { authorize: shared });
    const task = await run(first, "alice", "ctx-s");
    await first.close();

    const second = serve(await approvalAgent(store, turns), { authorize: shared });
    assert.equal((await call(second, "ListTasks", { contextId: "ctx-s" }, "bob")).result.totalSize, 0);
    const [theirs, own] = await Promise.all([
      call(second, "GetTask", { id: task.id }, "bob"),
      call(second, "GetTask", { id: task.id }, "alice"),
    ]);
    assert.equal(theirs.error?.code, -32001);
    assert.equal(own.error, undefined);
    assert.deepEqual(ids(await call(second, "ListTasks", { contextId: "ctx-s" })), [task.id]);
    const decide = (user: string) =>
      call(
        second,
        "SendMessage",
        {
          message: {
            messageId: "m-decide",
            role: "ROLE_USER",
            taskId: task.id,
            extensions: [PRISM_DECISIONS_EXTENSION],
            parts: [{ data: { decisions: [{ approvalId: own.result.status.message.parts[0].data.approvalId, outcome: "allow_once" }] } }],
          },
        },
        user,
      );
    assert.equal((await decide("bob")).error?.code, -32001);
    assert.equal((await decide("alice")).result.task.status.state, "TASK_STATE_COMPLETED");
    await second.close();
  });

  it("a_stored_run_without_a_starter_is_recovered_only_in_the_principals_own_scope", async () => {
    // As written by an earlier version, or by another host over the same store.
    const memory = createMemorySessionStore();
    const store: SessionStore = {
      ...memory,
      append: (entry, options) =>
        memory.append(entry.message ? { ...entry, message: { ...entry.message, metadata: undefined } } : entry, options),
    };
    const turns = { n: 0 };
    const first = serve(await approvalAgent(store, turns));
    const derived = await run(first, "alice", "ctx-own");
    turns.n = 0;
    const custom = await run(first, "alice/acme", "ctx-acme");
    assert.equal((await call(first, "GetTask", { id: custom.id }, "alice/acme")).result.status.state, "TASK_STATE_INPUT_REQUIRED");
    const more = (handle: Handle, contextId: string, user: string) => call(handle, "SendMessage", send("go on", { contextId }), user);
    assert.equal((await more(first, "ctx-acme", "alice/acme")).error?.code, -32602, "the live task can still be answered");
    await first.close();
    turns.n = 0;
    const second = serve(await approvalAgent(store, turns));
    assert.equal((await call(second, "GetTask", { id: derived.id })).result.id, derived.id);
    assert.equal((await call(second, "GetTask", { id: custom.id }, "alice/acme")).error?.code, -32001);
    assert.equal((await more(second, "ctx-own", "alice")).error?.code, -32602);
    // Nobody can answer that one, so it does not hold its context.
    const next = await more(second, "ctx-acme", "alice/acme");
    assert.equal(next.error, undefined);
    assert.notEqual(next.result.task.id, custom.id);
    await second.close();
  });

  it("pages_are_newest_first_and_cover_every_task_once", async () => {
    const handle = serve(await textAgent());
    const oldestFirst = await runInOrder(handle, 5);
    const pages: string[][] = [];
    let pageToken = "";
    do {
      const reply = await call(handle, "ListTasks", { pageSize: 2, pageToken });
      assert.equal(reply.error, undefined);
      assert.equal(reply.result.pageSize, 2);
      assert.equal(reply.result.totalSize, 5);
      pages.push(ids(reply));
      pageToken = reply.result.nextPageToken;
    } while (pageToken);
    assert.deepEqual(pages, [oldestFirst.slice(3).reverse(), oldestFirst.slice(1, 3).reverse(), oldestFirst.slice(0, 1)]);
    await handle.close();
  });

  it("page_token_of_another_principal_is_refused", async () => {
    const handle = serve(await textAgent());
    for (const user of ["alice", "alice", "bob", "bob"]) await run(handle, user);
    const { nextPageToken } = (await call(handle, "ListTasks", { pageSize: 1 })).result;
    assert.ok(nextPageToken);
    const refuse = async (params: Record<string, unknown>, user?: string, target = handle) =>
      assert.equal((await call(target, "ListTasks", params, user)).error?.code, -32602, JSON.stringify(params));
    await refuse({ pageSize: 1, pageToken: nextPageToken }, "bob");
    await refuse({ pageSize: 1, pageToken: nextPageToken }, "alice/acme");
    await refuse({ pageSize: 1, pageToken: nextPageToken, status: "TASK_STATE_COMPLETED" });
    await refuse({ pageToken: "x" });
    await refuse({ pageToken: `${Buffer.from('{"timestamp":"0","id":""}').toString("base64url")}.AAAA` });
    // Tokens do not outlive the handler that issued them.
    const restarted = serve(await textAgent());
    await refuse({ pageSize: 1, pageToken: nextPageToken }, "alice", restarted);
    assert.equal((await call(handle, "ListTasks", { pageSize: 1, pageToken: nextPageToken })).result.tasks.length, 1);
    await restarted.close();
    await handle.close();
  });

  it("filters_artifacts_and_history_follow_the_request", async () => {
    const handle = serve(await textAgent());
    const [older, newer] = await runInOrder(handle, 2);
    const { result } = await call(handle, "ListTasks", { includeArtifacts: true, historyLength: 1 });
    assert.deepEqual(ids({ result }), [newer, older]);
    assert.equal(result.tasks[0].artifacts[0].parts[0].text, "done");
    assert.deepEqual(
      result.tasks[0].history.map((message: any) => message.parts[0].text),
      ["done"],
    );
    const { timestamp } = result.tasks[0].status;
    assert.deepEqual(ids(await call(handle, "ListTasks", { statusTimestampAfter: timestamp })), [newer], "the bound is inclusive");
    assert.deepEqual(ids(await call(handle, "ListTasks", { status: "TASK_STATE_WORKING" })), []);
    for (const params of [
      { pageSize: 0 },
      { pageSize: 101 },
      { pageSize: "10" },
      { status: "DONE" },
      { contextId: "not an id" },
      { statusTimestampAfter: "yesterday" },
      { includeArtifacts: "yes" },
      { historyLength: -1 },
    ]) {
      assert.equal((await call(handle, "ListTasks", params)).error?.code, -32602, JSON.stringify(params));
    }
    await handle.close();
  });

  it("a_page_over_max_response_bytes_ends_early_and_continues", async () => {
    const handle = serve(await textAgent({ texts: ["x".repeat(6_000)] }), { limits: { maxResponseBytes: 16 * 1024 } });
    const oldestFirst = await runInOrder(handle, 3);
    const first = await call(handle, "ListTasks", { includeArtifacts: true });
    assert.deepEqual(ids(first), [oldestFirst[2]]);
    const second = await call(handle, "ListTasks", { includeArtifacts: true, pageToken: first.result.nextPageToken });
    assert.deepEqual(ids(second), [oldestFirst[1]]);
    await handle.close();
  });

  it("a_task_larger_than_a_page_is_listed_shortened_and_does_not_stop_paging", async () => {
    const handle = serve(await textAgent(), { limits: { maxResponseBytes: 16 * 1024 } });
    const oldest = await run(handle);
    await Bun.sleep(2);
    let large = "";
    for (let index = 0; index < 4; index += 1) {
      const reply = await call(handle, "SendMessage", send("x".repeat(6_000), { contextId: "ctx-large" }));
      large = reply.result.task.id;
    }
    await Bun.sleep(2);
    const newest = await run(handle);
    const seen = new Map<string, any>();
    let pageToken = "";
    do {
      const reply = await call(handle, "ListTasks", { historyLength: 10, includeArtifacts: true, pageToken });
      assert.equal(reply.error, undefined);
      for (const task of reply.result.tasks) seen.set(task.id, task);
      pageToken = reply.result.nextPageToken;
    } while (pageToken);
    assert.equal(seen.size, 6);
    assert.equal(seen.get(large).status.state, "TASK_STATE_COMPLETED");
    assert.equal(seen.get(large).history, undefined);
    assert.equal(seen.get(large).artifacts, undefined);
    assert.equal(seen.get(newest.id).history.length, 2);
    assert.equal(seen.get(oldest.id).history.length, 2);
    await handle.close();
  });
});
