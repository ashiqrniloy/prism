import { expect, test } from "bun:test";
import { type CheckpointStore, createMemoryCheckpointStore } from "@arnilo/prism-extensions/workflows";
import { policyDefault, routeHostUi } from "../index.js";

test("answer_log_has_no_values_and_survives_restart", async () => {
  const store = createMemoryCheckpointStore({ maxPageSize: 1 });
  const router = routeHostUi(
    [
      {
        name: "private",
        kinds: ["input", "secret"],
        ui: {
          async request() {
            return { status: "answered", value: "private-answer" } as never;
          },
        },
      },
    ],
    { answerLog: store, ownership: { tenantId: "ours" } },
  );
  await router.request({ kind: "input", title: "private-title", value: "private-prefill", sessionId: "s" });
  await router.request({ kind: "secret", title: "Key", ref: "env:KEY", sessionId: "s" });
  const restarted = routeHostUi([policyDefault()], { answerLog: store, ownership: { tenantId: "ours" } });
  expect(await restarted.answers()).toHaveLength(2);
  expect(await restarted.answers({ sessionId: "s", limit: 1 })).toHaveLength(1);
  expect(await restarted.answers({ sessionId: "other" })).toHaveLength(0);
  const serialized = JSON.stringify([await router.answers(), await store.listCheckpoints({ namespace: "headless.answers" })]);
  for (const text of ["private-answer", "private-title", "private-prefill", "env:KEY"]) expect(serialized).not.toContain(text);
  const foreign = routeHostUi([policyDefault()], { answerLog: store, ownership: { tenantId: "theirs" } });
  expect(await foreign.answers()).toEqual([]);
  const unscoped = routeHostUi([policyDefault()], { answerLog: store });
  expect(await unscoped.answers()).toEqual([]);
});

test("answer_log_is_bounded_and_returns_copies", async () => {
  const router = routeHostUi([policyDefault()], { limits: { maxAnswers: 2 } });
  for (const sessionId of ["a", "b", "c"]) await router.request({ kind: "confirm", title: "?", sessionId });
  expect((await router.answers()).map((row) => row.sessionId)).toEqual(["b", "c"]);
  Object.assign((await router.answers())[0]!, { route: "mutated" });
  expect((await router.answers())[0]?.route).toBe("policy");
});

test("answer_log_write_failure_is_surfaced", async () => {
  const store: CheckpointStore = {
    ...createMemoryCheckpointStore(),
    async saveCheckpoint() {
      throw new Error("disk failed");
    },
  };
  const router = routeHostUi([policyDefault()], { answerLog: store });
  await expect(router.request({ kind: "confirm", title: "?" })).rejects.toThrow("disk failed");
});

test("answered_offer_checkpoint_is_deleted", async () => {
  // Durable rows keep the newest `maxAnswers` of the scope: each later answer deletes the oldest row.
  const store = createMemoryCheckpointStore({ maxPageSize: 1 });
  let deletes = 0;
  const counted: CheckpointStore = {
    ...store,
    deleteCheckpoint: (input) => {
      deletes += 1;
      return store.deleteCheckpoint(input);
    },
  };
  const theirs = routeHostUi([policyDefault()], { answerLog: counted, ownership: { tenantId: "theirs" } });
  await theirs.request({ kind: "confirm", title: "?", sessionId: "foreign" });
  const router = routeHostUi([policyDefault()], { answerLog: counted, ownership: { tenantId: "ours" }, limits: { maxAnswers: 2 } });
  for (const sessionId of ["a", "b", "c", "d"]) await router.request({ kind: "confirm", title: "?", sessionId });
  expect(deletes).toBe(2);
  expect(await storedCount(store, "ours")).toBe(2);
  expect((await router.answers()).map((row) => row.sessionId)).toEqual(["c", "d"]);
  // Another scope's row is never pruned by this log.
  expect((await theirs.answers()).map((row) => row.sessionId)).toEqual(["foreign"]);

  // A restarted log with a lower bound prunes the stored rows once, on its first write.
  const restarted = routeHostUi([policyDefault()], { answerLog: counted, ownership: { tenantId: "ours" }, limits: { maxAnswers: 1 } });
  await restarted.request({ kind: "confirm", title: "?", sessionId: "e" });
  expect((await restarted.answers()).map((row) => row.sessionId)).toEqual(["e"]);
  expect(await storedCount(store, "ours")).toBe(1);
});

test("answer_log_keeps_a_held_row_and_goes_on", async () => {
  const store = createMemoryCheckpointStore();
  let refusal = "ERR_PRISM_LIFECYCLE_HELD";
  const holding: CheckpointStore = {
    ...store,
    async deleteCheckpoint(input) {
      const row = await store.loadCheckpoint(input);
      if ((row?.value as { sessionId?: string } | undefined)?.sessionId === "a") throw Object.assign(new Error("held"), { code: refusal });
      return store.deleteCheckpoint(input);
    },
  };
  const open = () => routeHostUi([policyDefault()], { answerLog: holding, ownership: { tenantId: "ours" }, limits: { maxAnswers: 2 } });
  const router = open();
  for (const sessionId of ["a", "b", "c", "d"]) await router.request({ kind: "confirm", title: "?", sessionId });
  // The held row stays next to the newest two, and the rows after it are still pruned.
  expect(await storedCount(store, "ours")).toBe(3);
  expect((await router.answers()).map((row) => row.sessionId)).toEqual(["c", "d"]);
  await open().request({ kind: "confirm", title: "?", sessionId: "e" });
  expect(await storedCount(store, "ours")).toBe(3);
  // Any other refusal is still a failure.
  refusal = "EIO";
  await expect(open().request({ kind: "confirm", title: "?", sessionId: "f" })).rejects.toThrow("held");
});

async function storedCount(store: CheckpointStore, tenantId: string): Promise<number> {
  let count = 0;
  let cursor: string | undefined;
  do {
    const page = await store.listCheckpoints({ namespace: "headless.answers", tenantId, ...(cursor === undefined ? {} : { cursor }) });
    count += page.items.length;
    cursor = page.nextCursor;
  } while (cursor !== undefined);
  return count;
}
