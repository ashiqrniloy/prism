import { expect, test } from "bun:test";
import { once } from "node:events";
import { PassThrough, Writable } from "node:stream";
import { jsonRpc } from "../transports/json-rpc.js";
import { harness } from "./fixtures/harness.js";
import { rpcAdapter, rpcSource } from "./fixtures/rpc-adapter.js";

function transport(stdin: Writable = new PassThrough(), stdout = new PassThrough()) {
  const child = { stdout, stdin } as any;
  const ctx = {
    run: { signal: new AbortController().signal, executeTools: async () => [] },
    spec: { name: "x", prismTools: [] },
    config: {},
    tools: [],
    host: {},
  } as any;
  const adapter = { descriptor: { vendor: "v", controls: { rewrite: false } }, requests: {} } as any;
  return { stdout, t: jsonRpc(child, adapter, ctx, {} as any, (value) => value) };
}

const burst = (n: number) => {
  let chunk = "";
  for (let i = 0; i < n; i++) chunk += `${JSON.stringify({ jsonrpc: "2.0", method: "item/delta", params: { delta: `tok${i}` } })}\n`;
  return chunk;
};

async function consume(frames: AsyncIterable<unknown>, n: number, each: (seen: number) => Promise<void>) {
  let seen = 0;
  for await (const _ of frames) {
    seen++;
    await each(seen);
    if (seen === n) break;
  }
  return seen;
}

test("notification_burst_with_slow_consumer_completes", async () => {
  // Probe p4: one 27 KB chunk of 400 notifications, 1 ms of consumer I/O per frame; failed after one frame.
  const { stdout, t } = transport();
  stdout.write(burst(400));
  expect(await consume(t.frames, 400, () => new Promise((resolve) => setTimeout(resolve, 1)))).toBe(400);
  await t.close();
});

test("five_thousand_notifications_with_fast_consumer_complete", async () => {
  // Probe p4b: a microtask-only consumer; failed at frame 768.
  const { stdout, t } = transport();
  stdout.write(burst(5000));
  expect(await consume(t.frames, 5000, async () => undefined)).toBe(5000);
  await t.close();
});

// A vendor writing to a small pipe: it blocks while the pipe is full, as a child process blocks on stdout.
async function vendorWrites(stdout: PassThrough, text: string) {
  for (const line of text.split(/(?<=\n)/)) if (!stdout.write(line)) await once(stdout, "drain");
}

test("notifications_before_open_reply_do_not_deadlock", async () => {
  const { stdout, t } = transport();
  let openDone: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    openDone = resolve;
  });
  // A consumer is already iterating and holds its first frame until the open finishes, so the queue fills:
  // only the open guard keeps the read loop going until the reply, which sits behind the burst.
  const consumer = consume(t.frames, Number.POSITIVE_INFINITY, async (n) => {
    if (n === 1) await gate;
  });
  stdout.write(burst(1));
  await new Promise((resolve) => setTimeout(resolve, 5));
  const opened = t.open?.({ method: "initialize" }).finally(openDone);
  stdout.write(`${burst(1000)}${JSON.stringify({ jsonrpc: "2.0", id: 1, result: { ok: true } })}\n`);
  const items = await opened;
  expect(items?.length).toBe(1001);
  await t.close();
  stdout.end();
  await consumer;
}, 5000);

test("paused_read_with_pending_stdin_write_does_not_deadlock", async () => {
  // The vendor reads stdin only after it has written all its stdout, through a pipe that holds 1 KiB.
  let vendorDone = false;
  const stdin = new Writable({
    highWaterMark: 1,
    write(_chunk, _encoding, callback) {
      const poll = () => (vendorDone ? callback() : setTimeout(poll, 2));
      poll();
    },
  });
  const stdout = new PassThrough({ highWaterMark: 1024 });
  const { t } = transport(stdin, stdout);
  void vendorWrites(stdout, burst(1000)).then(() => {
    vendorDone = true;
    stdout.end();
  });
  const seen = await consume(t.frames, 1000, async (n) => {
    if (n === 1) await t.send({ method: "turn.steer", notify: true });
  });
  expect(seen).toBe(1000);
  await t.close();
}, 5000);

test("vendor_blocks_on_full_pipe_while_consumer_is_slow", async () => {
  const stdout = new PassThrough({ highWaterMark: 1024 });
  const { t } = transport(new PassThrough(), stdout);
  let written = 0;
  const vendor = (async () => {
    for (const line of burst(2000).split(/(?<=\n)/)) {
      written++;
      if (!stdout.write(line)) await once(stdout, "drain");
    }
  })();
  let maxAhead = 0;
  const seen = await consume(t.frames, 2000, async (n) => {
    maxAhead = Math.max(maxAhead, written - n);
    if (n % 100 === 0) await new Promise((resolve) => setTimeout(resolve, 1));
  });
  await vendor;
  expect(seen).toBe(2000);
  // The read loop pauses at 256 queued frames; with the pipe's slack the vendor never runs far ahead.
  expect(maxAhead).toBeLessThan(400);
  await t.close();
}, 5000);

test("flood_past_open_byte_bound_fails_the_run", async () => {
  const h = await harness({
    adapter: rpcAdapter,
    source: `import {createInterface} from 'node:readline';const pad='x'.repeat(1024);createInterface({input:process.stdin}).once('line',()=>{for(let i=0;i<9000;i++)console.log(JSON.stringify({jsonrpc:'2.0',method:'activity',params:{kind:'notice',level:'info',code:'flood',message:pad}}));});`,
  });
  try {
    const result = await h.session.run("go");
    expect(result.error?.message).toContain("pending frame limit exceeded");
  } finally {
    await h.close();
  }
});

test("host_set_buffered_frame_bytes_lowers_the_open_bound", async () => {
  const h = await harness({
    adapter: rpcAdapter,
    config: { maxBufferedFrameBytes: 16_384, maxLineBytes: 16_384 },
    source: `import {createInterface} from 'node:readline';const pad='x'.repeat(1024);createInterface({input:process.stdin}).once('line',()=>{for(let i=0;i<100;i++)console.log(JSON.stringify({jsonrpc:'2.0',method:'activity',params:{kind:'notice',level:'info',code:'flood',message:pad}}));});`,
  });
  try {
    const result = await h.session.run("go");
    expect(result.error?.message).toContain("pending frame limit exceeded");
  } finally {
    await h.close();
  }
});

test("open_notifications_under_byte_bound_are_kept", async () => {
  // 300 notifications during open: over the old 256-frame cap, well under 8 MiB.
  const h = await harness({
    adapter: rpcAdapter,
    source: rpcSource("done();").replace(
      "if(m.method==='initialize'){",
      "if(m.method==='initialize'){for(let i=0;i<300;i++)notice('early','x');",
    ),
  });
  try {
    const result = await h.session.run("go");
    expect(result.error).toBeUndefined();
    expect(h.events.filter((event: any) => event.name === "agent.notice").length).toBe(300);
  } finally {
    await h.close();
  }
});

test("burst_after_prompt_with_real_process_completes", async () => {
  const h = await harness({
    adapter: rpcAdapter,
    source: rpcSource("for(let i=0;i<2000;i++)notice('burst',String(i));done();"),
  });
  try {
    const result = await h.session.run("go");
    expect(result.error).toBeUndefined();
    expect(h.events.filter((event: any) => event.name === "agent.notice").length).toBe(2000);
  } finally {
    await h.close();
  }
});
