import { spyOn, test } from "bun:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import type { AgentEvent } from "@arnilo/prism";
import { exitCodeFor, HOST_EXIT_CODES, UsageError } from "../exit.js";
import type { JsonlWriter } from "../jsonl.js";
import { runHostCommand, streamRun } from "../run.js";

function memoryIO() {
  const lines: unknown[] = [];
  const errors: string[] = [];
  let ended = 0;
  const out: JsonlWriter = {
    async write(value: unknown) {
      lines.push(value);
    },
    async end() {
      ended += 1;
    },
  };
  return {
    lines,
    errors,
    get ended() {
      return ended;
    },
    out,
    err: (text: string) => errors.push(text),
  };
}

async function* eventsOf(items: readonly AgentEvent[]): AsyncIterable<AgentEvent> {
  for (const item of items) yield item;
}

test("first_signal_aborts_disposes_and_returns_130", async () => {
  const signalSource = new EventEmitter();
  const io = memoryIO();
  const order: string[] = [];
  let started!: () => void;
  const ready = new Promise<void>((resolve) => {
    started = resolve;
  });

  const pending = runHostCommand({
    signalSource,
    out: io.out,
    err: io.err,
    exitLine: (code) => ({ type: "test.exit", code }),
    exit: () => assert.fail("first signal must not call exit"),
    open: ({ defer }) => {
      defer(() => order.push("open-defer"));
      return { dispose: () => order.push("dispose") };
    },
    body: async ({ signal, defer }) => {
      defer(() => order.push("body-defer"));
      started();
      await new Promise<void>((resolve) => {
        signal.addEventListener("abort", () => resolve(), { once: true });
      });
      assert.equal(signal.aborted, true);
      return 0;
    },
  });

  await ready;
  signalSource.emit("SIGINT");
  const code = await pending;
  assert.equal(code, HOST_EXIT_CODES.sigint);
  assert.deepEqual(io.lines, [{ type: "test.exit", code: 130 }]);
  assert.equal(io.ended, 1);
  assert.deepEqual(order, ["body-defer", "dispose", "open-defer"]);
  assert.equal(signalSource.listenerCount("SIGINT"), 0);
  assert.equal(signalSource.listenerCount("SIGTERM"), 0);
});

test("sigterm_returns_143_and_on_signal_stop_preserves_body_code", async () => {
  const termSource = new EventEmitter();
  const termIO = memoryIO();
  let termReady!: () => void;
  const startedTerm = new Promise<void>((resolve) => {
    termReady = resolve;
  });
  const termPending = runHostCommand({
    signalSource: termSource,
    out: termIO.out,
    err: termIO.err,
    exitLine: (code) => ({ type: "test.exit", code }),
    open: () => ({ dispose: () => undefined }),
    body: async ({ signal }) => {
      termReady();
      await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
      throw new Error("aborted");
    },
  });
  await startedTerm;
  termSource.emit("SIGTERM");
  assert.equal(await termPending, HOST_EXIT_CODES.sigterm);
  assert.deepEqual(termIO.lines, [{ type: "test.exit", code: 143 }]);

  const stopSource = new EventEmitter();
  const stopIO = memoryIO();
  let stopReady!: () => void;
  const startedStop = new Promise<void>((resolve) => {
    stopReady = resolve;
  });
  const stopPending = runHostCommand({
    signalSource: stopSource,
    onSignal: "stop",
    out: stopIO.out,
    err: stopIO.err,
    exitLine: (code) => ({ type: "test.exit", code }),
    open: () => ({ dispose: () => undefined }),
    body: async ({ signal }) => {
      stopReady();
      await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
      return 0;
    },
  });
  await startedStop;
  stopSource.emit("SIGTERM");
  assert.equal(await stopPending, 0);
  assert.deepEqual(stopIO.lines, [{ type: "test.exit", code: 0 }]);
});

test("second_signal_exits_immediately", async () => {
  const signalSource = new EventEmitter();
  const io = memoryIO();
  const exits: number[] = [];
  let release!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  let started!: () => void;
  const ready = new Promise<void>((resolve) => {
    started = resolve;
  });

  const pending = runHostCommand({
    signalSource,
    out: io.out,
    err: io.err,
    exitLine: (code) => ({ type: "test.exit", code }),
    exit: (code) => exits.push(code),
    open: () => ({ dispose: () => undefined }),
    body: async () => {
      started();
      await released;
      return 0;
    },
  });

  await ready;
  signalSource.emit("SIGINT");
  assert.equal(io.lines.length, 0);
  signalSource.emit("SIGTERM");
  assert.deepEqual(exits, [130]);
  assert.equal(io.lines.length, 0);
  release();
  await pending;
});

test("every_outcome_writes_the_exit_line", async () => {
  const cases: { name: string; expected: number; run: (io: ReturnType<typeof memoryIO>) => Promise<number> }[] = [
    {
      name: "completed",
      expected: 0,
      run: (io) =>
        runHostCommand({
          signalSource: new EventEmitter(),
          out: io.out,
          err: io.err,
          exitLine: (code) => ({ type: "test.exit", code }),
          open: () => ({ dispose: () => undefined }),
          body: () => exitCodeFor("completed"),
        }),
    },
    {
      name: "stopped",
      expected: 0,
      run: (io) =>
        runHostCommand({
          signalSource: new EventEmitter(),
          out: io.out,
          err: io.err,
          exitLine: (code) => ({ type: "test.exit", code }),
          open: () => ({ dispose: () => undefined }),
          body: () => exitCodeFor("stopped"),
        }),
    },
    {
      name: "failed",
      expected: 1,
      run: (io) =>
        runHostCommand({
          signalSource: new EventEmitter(),
          out: io.out,
          err: io.err,
          exitLine: (code) => ({ type: "test.exit", code }),
          open: () => ({ dispose: () => undefined }),
          body: () => exitCodeFor("failed"),
        }),
    },
    {
      name: "suspended",
      expected: 3,
      run: (io) =>
        runHostCommand({
          signalSource: new EventEmitter(),
          out: io.out,
          err: io.err,
          exitLine: (code) => ({ type: "test.exit", code }),
          open: () => ({ dispose: () => undefined }),
          body: () => exitCodeFor("suspended"),
        }),
    },
    {
      name: "usage",
      expected: 2,
      run: (io) =>
        runHostCommand({
          signalSource: new EventEmitter(),
          out: io.out,
          err: io.err,
          exitLine: (code) => ({ type: "test.exit", code }),
          open: () => {
            throw new UsageError("bad flag");
          },
          body: () => 0,
        }),
    },
    {
      name: "host_config_error",
      expected: 2,
      run: (io) =>
        runHostCommand({
          signalSource: new EventEmitter(),
          out: io.out,
          err: io.err,
          exitLine: (code) => ({ type: "test.exit", code }),
          open: () => {
            const error = new Error("bad config") as Error & { code: string };
            error.code = "ERR_PRISM_HOST_CONFIG";
            throw error;
          },
          body: () => 0,
        }),
    },
    {
      name: "thrown",
      expected: 1,
      run: (io) =>
        runHostCommand({
          signalSource: new EventEmitter(),
          out: io.out,
          err: io.err,
          exitLine: (code) => ({ type: "test.exit", code }),
          open: () => ({ dispose: () => undefined }),
          body: () => {
            throw new Error("boom");
          },
        }),
    },
  ];

  for (const entry of cases) {
    const io = memoryIO();
    const code = await entry.run(io);
    assert.equal(code, entry.expected, entry.name);
    assert.deepEqual(io.lines, [{ type: "test.exit", code: entry.expected }], entry.name);
    assert.equal(io.ended, 1, entry.name);
  }

  // stderr-once-open routes exit line to stderr after open, stdout before open.
  const openFailIO = memoryIO();
  const openFailCode = await runHostCommand({
    signalSource: new EventEmitter(),
    out: openFailIO.out,
    err: openFailIO.err,
    exitLineTo: "stderr-once-open",
    exitLine: (code) => ({ type: "test.exit", code }),
    open: () => {
      throw new UsageError("cannot open");
    },
    body: () => 0,
  });
  assert.equal(openFailCode, 2);
  assert.deepEqual(openFailIO.lines, [{ type: "test.exit", code: 2 }]);

  const afterOpenIO = memoryIO();
  const afterOpenCode = await runHostCommand({
    signalSource: new EventEmitter(),
    out: afterOpenIO.out,
    err: afterOpenIO.err,
    exitLineTo: "stderr-once-open",
    exitLine: (code) => ({ type: "test.exit", code }),
    open: () => ({ dispose: () => undefined }),
    body: () => 0,
  });
  assert.equal(afterOpenCode, 0);
  assert.deepEqual(afterOpenIO.lines, []);
  assert.equal(afterOpenIO.ended, 0);
  assert.deepEqual(afterOpenIO.errors, [JSON.stringify({ type: "test.exit", code: 0 })]);

  // Omitted exitLine writes nothing and still flushes caller-supplied out.
  const noExitLineIO = memoryIO();
  const noExitLineCode = await runHostCommand({
    signalSource: new EventEmitter(),
    out: noExitLineIO.out,
    err: noExitLineIO.err,
    open: () => ({ dispose: () => undefined }),
    body: () => 0,
  });
  assert.equal(noExitLineCode, 0);
  assert.deepEqual(noExitLineIO.lines, []);
  assert.equal(noExitLineIO.ended, 1);
});

test("kit_never_calls_process_exit", async () => {
  const exitSpy = spyOn(process, "exit").mockImplementation((() => undefined) as never);
  try {
    const io = memoryIO();
    assert.equal(
      await runHostCommand({
        signalSource: new EventEmitter(),
        out: io.out,
        err: io.err,
        exitLine: (code) => ({ type: "test.exit", code }),
        open: () => ({ dispose: () => undefined }),
        body: () => 0,
      }),
      0,
    );
    assert.equal(
      await runHostCommand({
        signalSource: new EventEmitter(),
        out: io.out,
        err: io.err,
        exitLine: (code) => ({ type: "test.exit", code }),
        open: () => {
          throw new UsageError("bad");
        },
        body: () => 0,
      }),
      2,
    );
    assert.equal(
      await runHostCommand({
        signalSource: new EventEmitter(),
        out: io.out,
        err: io.err,
        exitLine: (code) => ({ type: "test.exit", code }),
        open: () => ({ dispose: () => undefined }),
        body: () => {
          throw new Error("boom");
        },
      }),
      1,
    );
    const sigSource = new EventEmitter();
    let ready!: () => void;
    const started = new Promise<void>((resolve) => {
      ready = resolve;
    });
    const sigRun = runHostCommand({
      signalSource: sigSource,
      out: io.out,
      err: io.err,
      exitLine: (code) => ({ type: "test.exit", code }),
      open: () => ({ dispose: () => undefined }),
      body: async ({ signal }) => {
        ready();
        await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
        return 0;
      },
    });
    await started;
    sigSource.emit("SIGINT");
    assert.equal(await sigRun, 130);
    assert.equal(exitSpy.mock.calls.length, 0);
  } finally {
    exitSpy.mockRestore();
  }
});

test("stream_run_writes_events_and_returns_terminal_status", async () => {
  const io = memoryIO();
  const completed = await streamRun(
    io.out,
    eventsOf([
      { type: "run.completed", sessionId: "s", runId: "r", status: "completed", timestamp: "2026-01-01T00:00:00.000Z" } as AgentEvent,
    ]),
  );
  assert.equal(completed, "completed");

  const stopped = await streamRun(
    io.out,
    eventsOf([
      { type: "run.completed", sessionId: "s", runId: "r", status: "stopped", timestamp: "2026-01-01T00:00:00.000Z" } as AgentEvent,
    ]),
  );
  assert.equal(stopped, "stopped");

  const suspended = await streamRun(
    io.out,
    eventsOf([
      {
        type: "run.suspended",
        sessionId: "s",
        runId: "r",
        version: 1,
        interruption: { kind: "tool_approval", reason: "approval required" },
        timestamp: "2026-01-01T00:00:00.000Z",
      } as AgentEvent,
    ]),
  );
  assert.equal(suspended, "suspended");

  const failed = await streamRun(
    io.out,
    eventsOf([
      {
        type: "run.failed",
        sessionId: "s",
        runId: "r",
        error: { code: "ERR_TEST", message: "boom" },
        timestamp: "2026-01-01T00:00:00.000Z",
      } as AgentEvent,
    ]),
  );
  assert.equal(failed, "failed");

  const empty = await streamRun(io.out, eventsOf([]));
  assert.equal(empty, undefined);
  assert.equal(io.lines.length, 4);
});
