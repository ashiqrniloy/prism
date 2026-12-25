import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { parseSseStream } from "@arnilo/prism-hosts/kit";
import { approvalAgent, call, gate, rpc, send, serve, textAgent } from "./fixtures.js";

/** The results of an SSE response, one at a time. */
function reader(response: Response): () => Promise<any> {
  const frames = parseSseStream(response.body as ReadableStream<Uint8Array>, { maxFrameBytes: 1024 * 1024 })[Symbol.asyncIterator]();
  return async () => {
    const next = await frames.next();
    return next.done ? undefined : JSON.parse(next.value.data).result;
  };
}

describe("A2A SubscribeToTask", () => {
  it("resubscribe_mid_answer_loses_no_text", async () => {
    const middle = gate();
    const end = gate();
    const agent = await textAgent({
      texts: ["hello ", "from ", "the agent"],
      before: async (index, signal) => {
        if (index === 1) await middle.wait(signal);
        if (index === 2) await end.wait(signal);
      },
    });
    const handle = serve(agent);
    const response = await handle(rpc("SendStreamingMessage", send("hi")));
    const first = reader(response);
    const { id } = (await first()).task;
    assert.equal((await first()).artifactUpdate.artifact.parts[0].text, "hello ");

    // A second client reads the task mid-answer: it has not seen "hello ".
    const second = reader(await handle(rpc("SubscribeToTask", { id })));
    const { task } = await second();
    assert.equal(task.status.state, "TASK_STATE_WORKING");
    assert.equal(task.artifacts.length, 1);
    const pieces = new Map<string, string>(task.artifacts.map((item: any) => [item.artifactId, item.parts[0].text]));
    assert.deepEqual([...pieces.values()], ["hello "]);
    middle.open();
    end.open();
    for (let frame = await second(); frame; frame = await second()) {
      if (!frame.artifactUpdate) continue;
      const { artifact, append } = frame.artifactUpdate;
      assert.equal(append, true, "later text continues the artifact the snapshot opened");
      pieces.set(artifact.artifactId, (pieces.get(artifact.artifactId) ?? "") + artifact.parts[0].text);
    }
    assert.deepEqual([...pieces.values()], ["hello from the agent"]);
    const done = (await call(handle, "GetTask", { id })).result;
    assert.deepEqual(
      done.artifacts.map((item: any) => [item.artifactId, item.parts[0].text]),
      [...pieces],
    );
    await handle.close();
  });

  it("resubscribe_starts_with_the_task", async () => {
    const handle = serve(await approvalAgent());
    const { id } = (await call(handle, "SendMessage", send("publish"))).result.task;
    const next = reader(await handle(rpc("SubscribeToTask", { id })));
    const frame = await next();
    assert.equal(frame.task.id, id);
    assert.equal(frame.task.status.state, "TASK_STATE_INPUT_REQUIRED");
    assert.equal(await next(), undefined, "a waiting task's stream ends after its snapshot");
    await handle.close();
  });
});
