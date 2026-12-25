import { afterEach, describe, it, spyOn } from "bun:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { type Agent, createAgent, createMemorySessionStore, type Logger, providerDone, providerTextDelta } from "@arnilo/prism";
import { providerPackage } from "@arnilo/prism/provider-kit";
import { createHostLifecycle } from "@arnilo/prism-hosts/kit";
import {
  A2A_CARD_PATH,
  type A2AAgentCard,
  A2AConfigError,
  A2ALiteralSecretError,
  PRISM_DECISIONS_EXTENSION,
  type ServeA2AOptions,
  verifyA2APushSignature,
} from "../index.js";
import { resolveA2ALimits } from "../limits.js";
import { createPushSender } from "../push.js";
import { newRecord, TaskTable } from "../registry.js";
import { approvalAgent, call, card, gate, type Handle, send, serve, textAgent } from "./fixtures.js";

const KEY = "push-test-key-5d1f0c";
const KEY_REF = "env:PRISM_A2A_PUSH_TEST_KEY";
process.env.PRISM_A2A_PUSH_TEST_KEY = KEY;

const push = { enabled: true, signingKey: KEY_REF, allowLoopback: true } as const;
const FAST = { pushRetryDelayMs: 1 };

interface Notification {
  readonly headers: Headers;
  readonly body: string;
  readonly task: any;
}

const receivers: { stop(closeActive: boolean): unknown }[] = [];
afterEach(() => {
  for (const receiver of receivers.splice(0)) receiver.stop(true);
});

/** A loopback webhook. `answer` gives the status of each request; `next()` waits for the next one not read yet. */
function receiver(answer: (index: number) => number | Promise<number> = () => 204) {
  const seen: Notification[] = [];
  const waiters: (() => void)[] = [];
  let read = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const body = await request.text();
      const index = seen.push({ headers: request.headers, body, task: JSON.parse(body).task }) - 1;
      for (const wake of waiters.splice(0)) wake();
      return new Response(null, { status: await answer(index), headers: { location: "/elsewhere" } });
    },
  });
  receivers.push(server);
  return {
    url: `http://127.0.0.1:${server.port}/hook?k=query-secret`,
    seen,
    async next(): Promise<Notification> {
      while (seen.length <= read) await new Promise<void>((resolve) => waiters.push(resolve));
      return seen[read++] as Notification;
    },
  };
}

/** A logger whose `next()` waits for a warning. */
function recorder() {
  const lines: { message: string; data: any }[] = [];
  const waiters: (() => void)[] = [];
  let read = 0;
  const add = (message: string, data?: unknown) => {
    lines.push({ message, data });
    for (const wake of waiters.splice(0)) wake();
  };
  const log: Logger = { debug: add, info: add, warn: add, error: add };
  return {
    log,
    lines,
    async next() {
      while (lines.length <= read) await new Promise<void>((resolve) => waiters.push(resolve));
      return lines[read++] as (typeof lines)[number];
    },
  };
}

function loggedAgent(log: Logger, before?: (signal?: AbortSignal) => Promise<void>): Promise<Agent> {
  return createAgent({
    id: "a2a-push",
    model: { provider: "mock", model: "mock" },
    slots: { store: createMemorySessionStore() },
    host: { log },
    packages: [
      providerPackage("test-provider", [
        {
          id: "mock",
          async *generate(request) {
            await before?.(request.signal);
            yield providerTextDelta("done");
            yield providerDone();
          },
        },
      ]),
    ],
  });
}

const withPush = (agent: Agent, extra: Partial<ServeA2AOptions> = {}): Handle => serve(agent, { push, limits: FAST, ...extra });
const code = async (handle: Handle, method: string, params: unknown, user?: string) =>
  (await call(handle, method, params, user)).error?.code;

describe("A2A push notifications", () => {
  it("push_config_receives_signed_state_changes", async () => {
    const hook = receiver();
    const handle = withPush(await approvalAgent());
    const served = (await (await handle(new Request(`https://agents.example.test${A2A_CARD_PATH}`))).json()) as A2AAgentCard;
    assert.equal(served.capabilities?.pushNotifications, true);

    const config = { url: hook.url, token: "task-token", authentication: { scheme: "bearer", credentials: "webhook-credential" } };
    const { task } = (await call(handle, "SendMessage", send("publish", { configuration: { taskPushNotificationConfig: config } }))).result;
    const waiting = await hook.next();
    assert.deepEqual(waiting.task, task, "the body is the task as GetTask answers it");
    assert.equal(waiting.task.status.state, "TASK_STATE_INPUT_REQUIRED");
    assert.equal(waiting.headers.get("content-type"), "application/a2a+json");
    assert.equal(waiting.headers.get("authorization"), "Bearer webhook-credential");
    assert.equal(waiting.headers.get("x-a2a-notification-token"), "task-token");
    const signature = waiting.headers.get("x-prism-signature");
    assert.equal(verifyA2APushSignature(signature, waiting.body, KEY), true);
    assert.equal(verifyA2APushSignature(signature, `${waiting.body} `, KEY), false);
    assert.equal(verifyA2APushSignature(signature, waiting.body, "another key"), false);

    const { approvalId } = task.status.message.parts[0].data;
    const decide = {
      messageId: "m-decide",
      role: "ROLE_USER",
      taskId: task.id,
      extensions: [PRISM_DECISIONS_EXTENSION],
      parts: [{ data: { decisions: [{ approvalId, outcome: "allow_once" }] } }],
    };
    const resumed = await call(handle, "SendMessage", { message: decide });
    assert.equal(resumed.result.task.status.state, "TASK_STATE_COMPLETED");
    let last = await hook.next();
    // WORKING may be superseded by COMPLETED before it is sent.
    if (last.task.status.state === "TASK_STATE_WORKING") last = await hook.next();
    assert.deepEqual(last.task, resumed.result.task);
    assert.notEqual(last.headers.get("x-prism-event-id"), waiting.headers.get("x-prism-event-id"));
    await handle.close();
  });

  it("push_signature_is_fresh_and_well_formed", () => {
    const at = (offset: number) => {
      const timestamp = Math.floor(Date.now() / 1000) + offset;
      return `t=${timestamp},v1=${createHmac("sha256", KEY).update(`${timestamp}.{}`).digest("hex")}`;
    };
    assert.equal(verifyA2APushSignature(at(0), "{}", KEY), true);
    assert.equal(verifyA2APushSignature(at(0), new TextEncoder().encode("{}"), KEY), true);
    assert.equal(verifyA2APushSignature(at(-400), "{}", KEY), false);
    assert.equal(verifyA2APushSignature(at(400), "{}", KEY), false);
    assert.equal(verifyA2APushSignature(at(-400), "{}", KEY, { toleranceSeconds: 600 }), true);
    for (const header of [undefined, null, "", "v1=00", at(0).slice(0, -1), `${at(0)},v1=00`]) {
      assert.equal(verifyA2APushSignature(header, "{}", KEY), false);
    }
    assert.equal(verifyA2APushSignature(at(0), "{}", ""), false);
  });

  it("private_address_push_url_is_refused_at_registration_and_delivery", async () => {
    const handle = serve(await textAgent(), { push: { enabled: true, signingKey: KEY_REF } });
    for (const url of [
      "https://10.0.0.5/hook",
      "https://127.0.0.1/hook",
      "https://localhost/hook",
      "https://169.254.169.254/latest",
      "https://[::1]/hook",
      "http://93.184.216.34/hook",
      "https://user:pass@93.184.216.34/hook",
      "https://93.184.216.34/hook#part",
      "ftp://93.184.216.34/hook",
      "not a url",
    ]) {
      const refused = await call(handle, "SendMessage", send("hi", { configuration: { taskPushNotificationConfig: { url } } }));
      assert.equal(refused.error?.code, -32602, url);
    }
    assert.deepEqual((await call(handle, "ListTasks", {})).result.tasks, [], "no run was started");
    await handle.close();

    // The name resolves to a public address when it is registered, and to a private one when it is used.
    const answers = ["93.184.216.34", "10.0.0.5"];
    const { log, lines, next } = recorder();
    const sender = createPushSender({
      options: { enabled: true, signingKey: KEY_REF },
      limits: resolveA2ALimits(FAST),
      signingKey: async () => KEY,
      logger: () => log,
      resolver: async () => [{ address: answers.shift() as string, family: 4 }],
    });
    const record = newRecord("ctx", "run", { principalKey: "alice", scopeKey: "" }, "TASK_STATE_COMPLETED");
    const config = await sender.prepare({ url: "https://rebind.example/hook" });
    record.pushConfigs.set(config.id, config);
    sender.notify(record);
    assert.equal((await next()).data.reason, "ssrf_denied");
    assert.equal(lines.length, 1, "a refused address is not retried");
    await sender.close();
  });

  it("allow_hosts_limits_the_webhook_host", async () => {
    const hook = receiver();
    const agent = await textAgent();
    const refusing = withPush(agent, { push: { ...push, allowHosts: ["hooks.partner.example"] } });
    const params = send("hi", { configuration: { taskPushNotificationConfig: { url: hook.url } } });
    assert.equal(await code(refusing, "SendMessage", params), -32602);
    const allowing = withPush(agent, { push: { ...push, allowHosts: ["127.0.0.1"] } });
    assert.equal(await code(allowing, "SendMessage", params), undefined);
    await hook.next();
    for (const host of ["https://hooks.partner.example", "hooks.partner.example/path", ""]) {
      assert.throws(() => withPush(agent, { push: { ...push, allowHosts: [host] } }), A2AConfigError);
    }
    await refusing.close();
    await allowing.close();
  });

  it("redirects_are_not_followed", async () => {
    const hook = receiver(() => 307);
    const { log, next } = recorder();
    const handle = withPush(await loggedAgent(log));
    await call(handle, "SendMessage", send("hi", { configuration: { taskPushNotificationConfig: { url: hook.url } } }));
    assert.equal((await next()).data.reason, "redirect");
    assert.equal(hook.seen.length, 1);
    await handle.close();
  });

  it("push_credentials_are_never_returned_or_logged", async () => {
    const hook = receiver(() => 400);
    const { log, lines, next } = recorder();
    const hold = gate();
    const handle = withPush(await loggedAgent(log, hold.wait));
    const { task } = (await call(handle, "SendMessage", send("hi", { configuration: { returnImmediately: true } }))).result;
    const secrets = { token: "secret-token", authentication: { scheme: "Basic", credentials: "c2VjcmV0" } };
    const created = await call(handle, "CreateTaskPushNotificationConfig", { taskId: task.id, id: "mine", url: hook.url, ...secrets });
    const { id } = created.result;
    assert.notEqual(id, "mine", "the server assigns the id");
    assert.deepEqual(created.result, { id, taskId: task.id, url: hook.url });
    const got = await call(handle, "GetTaskPushNotificationConfig", { taskId: task.id, id });
    const listed = await call(handle, "ListTaskPushNotificationConfigs", { taskId: task.id });
    assert.deepEqual(got.result, created.result);
    assert.deepEqual(listed.result, { configs: [created.result], nextPageToken: "" });
    hold.open();
    assert.equal((await hook.next()).headers.get("authorization"), "Basic c2VjcmV0");
    assert.equal((await next()).data.reason, "http_400");
    assert.doesNotMatch(JSON.stringify([created, got, listed, lines]), /secret-token|c2VjcmV0|push-test-key/);
    assert.doesNotMatch(JSON.stringify(lines), /query-secret/);
    await handle.close();
  });

  it("bad_credentials_and_a_literal_signing_key_are_refused", async () => {
    const hook = receiver();
    const handle = withPush(await textAgent());
    for (const extra of [
      { token: "a\r\nx-injected: 1" },
      { token: "with space" },
      { token: 5 },
      { authentication: { scheme: "Digest", credentials: "x" } },
      { authentication: { scheme: "Bearer" } },
      { authentication: { scheme: "Bearer", credentials: "a\nb" } },
      { authentication: { scheme: "Bearer\r\n", credentials: "a" } },
      { authentication: "Bearer x" },
    ]) {
      const params = send("hi", { configuration: { taskPushNotificationConfig: { url: hook.url, ...extra } } });
      assert.equal(await code(handle, "SendMessage", params), -32602, JSON.stringify(extra));
    }
    const agent = await textAgent();
    assert.throws(() => serve(agent, { push: { enabled: true, signingKey: KEY } }), A2ALiteralSecretError);
    // An unset key refuses the registration: nothing is ever sent unsigned.
    const unset = withPush(agent, { push: { ...push, signingKey: "env:PRISM_A2A_PUSH_TEST_UNSET" } });
    const params = send("hi", { configuration: { taskPushNotificationConfig: { url: hook.url } } });
    assert.equal(await code(unset, "SendMessage", params), -32603);
    assert.equal(hook.seen.length, 0);
    await unset.close();
    await handle.close();
  });

  it("another_principal_cannot_register_on_a_task", async () => {
    const hook = receiver();
    const hold = gate();
    const handle = withPush(await textAgent({ before: (_index, signal) => hold.wait(signal) }));
    const { task } = (await call(handle, "SendMessage", send("hi", { configuration: { returnImmediately: true } }))).result;
    const mine = (await call(handle, "CreateTaskPushNotificationConfig", { taskId: task.id, url: hook.url })).result;
    for (const user of ["bob", "alice/acme"]) {
      assert.equal(await code(handle, "CreateTaskPushNotificationConfig", { taskId: task.id, url: hook.url }, user), -32001);
      for (const method of ["GetTaskPushNotificationConfig", "DeleteTaskPushNotificationConfig", "ListTaskPushNotificationConfigs"]) {
        assert.equal(await code(handle, method, { taskId: task.id, id: mine.id }, user), -32001, `${method} as ${user}`);
      }
    }
    assert.equal((await call(handle, "ListTaskPushNotificationConfigs", { taskId: task.id })).result.configs.length, 1);
    hold.open();
    await handle.close();
  });

  it("delete_is_idempotent_and_stops_notifications", async () => {
    const hook = receiver();
    const kept = receiver();
    const hold = gate();
    const handle = withPush(await textAgent({ before: (_index, signal) => hold.wait(signal) }));
    const { task } = (await call(handle, "SendMessage", send("hi", { configuration: { returnImmediately: true } }))).result;
    const create = async (url: string) => (await call(handle, "CreateTaskPushNotificationConfig", { taskId: task.id, url })).result.id;
    const gone = { taskId: task.id, id: await create(hook.url) };
    await create(kept.url);
    assert.deepEqual((await call(handle, "DeleteTaskPushNotificationConfig", gone)).result, {});
    assert.deepEqual((await call(handle, "DeleteTaskPushNotificationConfig", gone)).result, {});
    assert.equal(await code(handle, "GetTaskPushNotificationConfig", gone), -32001);
    hold.open();
    assert.equal((await kept.next()).task.status.state, "TASK_STATE_COMPLETED");
    assert.equal(hook.seen.length, 0);
    assert.equal(await code(handle, "CreateTaskPushNotificationConfig", { taskId: task.id, url: hook.url }), -32004, "a finished task");
    await handle.close();
  });

  it("configs_per_task_are_bounded_and_paged", async () => {
    const hook = receiver();
    const hold = gate();
    const agent = await textAgent({ before: (_index, signal) => hold.wait(signal) });
    const handle = withPush(agent, { limits: { ...FAST, maxPushConfigsPerTask: 3 } });
    const { task } = (await call(handle, "SendMessage", send("hi", { configuration: { returnImmediately: true } }))).result;
    const created: string[] = [];
    for (let index = 0; index < 3; index += 1) {
      created.push((await call(handle, "CreateTaskPushNotificationConfig", { taskId: task.id, url: hook.url })).result.id);
    }
    assert.equal(await code(handle, "CreateTaskPushNotificationConfig", { taskId: task.id, url: hook.url }), -32000);
    const first = (await call(handle, "ListTaskPushNotificationConfigs", { taskId: task.id, pageSize: 2 })).result;
    const second = (await call(handle, "ListTaskPushNotificationConfigs", { taskId: task.id, pageSize: 2, pageToken: first.nextPageToken }))
      .result;
    assert.deepEqual(
      [...first.configs, ...second.configs].map((config: any) => config.id),
      created,
    );
    assert.equal(second.nextPageToken, "");
    hold.open();
    await handle.close();
  });

  it("delivery_retries_are_bounded_and_do_not_block_the_task", async () => {
    const answer = gate();
    const statuses = [503, 429, 500];
    const failing = receiver(async (index) => {
      await answer.wait();
      return statuses[index] ?? 204;
    });
    const { log, next } = recorder();
    const handle = withPush(await loggedAgent(log));
    const configuration = { taskPushNotificationConfig: { url: failing.url } };
    // The webhook has not answered yet, and the blocking call returns all the same.
    const reply = await call(handle, "SendMessage", send("hi", { configuration }));
    assert.equal(reply.result.task.status.state, "TASK_STATE_COMPLETED");
    answer.open();
    assert.deepEqual((await next()).data, {
      taskId: reply.result.task.id,
      configId: (await call(handle, "ListTaskPushNotificationConfigs", { taskId: reply.result.task.id })).result.configs[0].id,
      reason: "http_500",
    });
    assert.equal(failing.seen.length, 3);
    const eventIds = new Set(failing.seen.map((item) => item.headers.get("x-prism-event-id")));
    assert.equal(eventIds.size, 1, "retries keep the event id");
    await handle.close();

    // Another 4xx stops at once.
    const refusing = receiver(() => 410);
    const again = recorder();
    const second = withPush(await loggedAgent(again.log));
    await call(second, "SendMessage", send("hi", { configuration: { taskPushNotificationConfig: { url: refusing.url } } }));
    assert.equal((await again.next()).data.reason, "http_410");
    assert.equal(refusing.seen.length, 1);
    await second.close();
  });

  it("a_silent_webhook_times_out", async () => {
    const never = receiver(() => new Promise<number>(() => {}));
    const { log, next } = recorder();
    const handle = withPush(await loggedAgent(log), { limits: { pushMaxAttempts: 1, pushTimeoutMs: 30 } });
    await call(handle, "SendMessage", send("hi", { configuration: { taskPushNotificationConfig: { url: never.url } } }));
    assert.equal((await next()).data.reason, "network");
    await handle.close();
  });

  it("one_principals_slow_webhook_does_not_hold_every_slot", async () => {
    const release = gate();
    const slow = receiver(async () => {
      await release.wait();
      return 204;
    });
    const quick = receiver();
    const { log, next } = recorder();
    const handle = withPush(await loggedAgent(log), { limits: { ...FAST, maxConcurrentPushes: 2, maxQueuedPushes: 1 } });
    const run = (url: string, user: string) =>
      call(handle, "SendMessage", send("hi", { configuration: { taskPushNotificationConfig: { url } } }), user);
    // Alice: one running, one waiting; the next one is over her queue.
    for (let index = 0; index < 3; index += 1) await run(slow.url, "alice");
    assert.equal((await next()).data.reason, "queue_full");
    // Bob is served although none of alice's webhooks has answered.
    await run(quick.url, "bob");
    assert.equal((await quick.next()).task.status.state, "TASK_STATE_COMPLETED");
    assert.equal(slow.seen.length, 1);
    release.open();
    await handle.close();
  });

  it("a_delivery_waiting_for_its_retry_holds_no_slot", async () => {
    const failing = receiver(() => 503);
    const quick = receiver();
    const limits = { maxConcurrentPushes: 1, maxQueuedPushes: 2, pushRetryDelayMs: 60_000 };
    const { log, next } = recorder();
    const handle = withPush(await loggedAgent(log), { limits });
    const run = (url: string) => call(handle, "SendMessage", send("hi", { configuration: { taskPushNotificationConfig: { url } } }));
    await run(failing.url);
    await failing.next();
    await run(quick.url);
    assert.equal((await quick.next()).task.status.state, "TASK_STATE_COMPLETED");
    // Waiting for a retry counts against the queue, so failing webhooks cannot pile up without a bound.
    await run(failing.url);
    await failing.next();
    await Bun.sleep(20);
    await run(failing.url);
    assert.equal((await next()).data.reason, "queue_full");
    await handle.close();
  });

  it("configs_are_dropped_after_the_grace_time_or_with_the_evicted_task", async () => {
    const hook = receiver();
    const grace: (() => void)[] = [];
    const realSetTimeout = globalThis.setTimeout;
    const timers = spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void, ms?: number) => {
      if (ms === 5 * 60_000) grace.push(run);
      return realSetTimeout(run, ms);
    }) as typeof setTimeout);
    const sender = createPushSender({
      options: push,
      limits: resolveA2ALimits(FAST),
      signingKey: async () => KEY,
      logger: () => undefined,
    });
    try {
      const table = new TaskTable(1, (record) => sender.forget(record));
      const finished = async (runId: string) => {
        const record = newRecord("ctx", runId, { principalKey: "alice", scopeKey: "" }, "TASK_STATE_COMPLETED");
        table.register(record);
        const config = await sender.prepare({ url: hook.url });
        record.pushConfigs.set(config.id, config);
        sender.notify(record);
        await hook.next();
        return record;
      };
      const first = await finished("run-1");
      assert.equal(first.pushConfigs.size, 1);
      const second = await finished("run-2");
      assert.equal(first.pushConfigs.size, 0, "the eviction dropped them");
      assert.equal(second.pushConfigs.size, 1);
      grace.at(-1)?.();
      assert.equal(second.pushConfigs.size, 0, "the grace time ended");

      // Nothing in the sender keeps an evicted record, and its artifacts, alive.
      const refs: WeakRef<object>[] = [];
      for (let index = 0; index < 20; index += 1) refs.push(new WeakRef(await finished(`run-gc-${index}`)));
      await Bun.sleep(5);
      (Bun as unknown as { gc(force: boolean): void }).gc(true);
      const alive = refs.filter((ref) => ref.deref() !== undefined).length;
      assert.ok(alive < 10, `${alive} of 20 records are still alive`);
    } finally {
      timers.mockRestore();
      await sender.close();
    }
  });

  it("drain_waits_for_deliveries_in_flight", async () => {
    const answer = gate();
    const hook = receiver(async () => {
      await answer.wait();
      return 204;
    });
    const lifecycle = createHostLifecycle({ drainTimeoutMs: 5_000 });
    const handle = withPush(await textAgent(), { lifecycle });
    await call(handle, "SendMessage", send("hi", { configuration: { taskPushNotificationConfig: { url: hook.url } } }));
    await hook.next();
    const draining = lifecycle.drain();
    answer.open();
    assert.deepEqual(await draining, { finished: 1, aborted: 0 });
    await handle.close();

    // Without an answer the drain's bound ends the delivery.
    const never = receiver(() => new Promise<number>(() => {}));
    const short = createHostLifecycle({ drainTimeoutMs: 20 });
    const stuck = withPush(await textAgent(), { lifecycle: short });
    await call(stuck, "SendMessage", send("hi", { configuration: { taskPushNotificationConfig: { url: never.url } } }));
    await never.next();
    assert.deepEqual(await short.drain(), { finished: 0, aborted: 1 });
    await stuck.close();
  });

  it("without_push_option_configs_are_refused_as_today", async () => {
    const handle = serve(await textAgent());
    const url = "https://hooks.example/a";
    assert.equal(await code(handle, "SendMessage", send("hi", { configuration: { taskPushNotificationConfig: { url } } })), -32003);
    for (const method of ["Create", "Get", "Delete"]) {
      assert.equal(await code(handle, `${method}TaskPushNotificationConfig`, { taskId: "t", id: "c", url }), -32003);
    }
    assert.equal(await code(handle, "ListTaskPushNotificationConfigs", { taskId: "t" }), -32003);
    assert.equal(handle.card.capabilities?.pushNotifications, false);
    const agent = await textAgent();
    assert.throws(() => serve(agent, { card: { ...card, capabilities: { pushNotifications: true } } }), A2AConfigError);
    await handle.close();
  });
});
