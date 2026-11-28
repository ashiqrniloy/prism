import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { harness } from "./fixtures/harness.js";
import { rpcAdapter, rpcSource } from "./fixtures/rpc-adapter.js";

/** True while any process is a member of process group `pgid`. */
function groupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

/**
 * Waits up to `ms` for the group to empty. Killed descendants are reparented to init and stay zombies until it
 * reaps them, and `kill(-pgid, 0)` still counts a zombie, so a check right after the run settles can race.
 */
async function groupGone(pgid: number, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (groupAlive(pgid)) {
    if (Date.now() >= deadline) return false;
    await Bun.sleep(10);
  }
  return true;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// A vendor whose shell tools run as children: `sleep 600`, and a descendant that ignores SIGINT and SIGTERM.
// It writes `<leader pid> <sleep pid> <stubborn pid>` to argv[2] and reports ready.
const vendor = (
  onLine: string,
) => `import {createInterface} from 'node:readline';import {spawn} from 'node:child_process';import {writeFileSync} from 'node:fs';
const sleeper=spawn('sleep',['600'],{stdio:'ignore'});
const stubborn=spawn(process.execPath,['-e',"process.on('SIGINT',()=>{});process.on('SIGTERM',()=>{});setInterval(()=>{},1e5)"],{stdio:'ignore'});
writeFileSync(process.argv[2],process.pid+' '+sleeper.pid+' '+stubborn.pid);
const write=x=>console.log(JSON.stringify(x));
createInterface({input:process.stdin}).on('line',()=>{${onLine}});
setInterval(()=>{},30000);`;

const posix = process.platform !== "win32";

test.skipIf(!posix)("abort_stops_the_vendor_process_group", async () => {
  const controller = new AbortController();
  let ready: () => void = () => {};
  const started = new Promise<void>((resolve) => {
    ready = resolve;
  });
  const h = await harness({
    config: { graceMs: 400 },
    source: vendor(`write({kind:'notice',level:'info',code:'ready',message:'go'});`),
    adapter: (base) => ({
      ...base,
      open: () => [],
      configure: () => ({ args: [`${h.root}/pids`] }),
      abort: [{ signal: "SIGINT" }, { signal: "SIGTERM" }],
      decode(frame) {
        const decoded = base.decode(frame);
        if (decoded.activity.some((a) => a.kind === "notice" && a.code === "ready")) ready();
        return decoded;
      },
    }),
  });
  try {
    const running = h.session.run("go", { signal: controller.signal });
    await started;
    const [leader, sleeper, stubborn] = readFileSync(`${h.root}/pids`, "utf8").split(" ").map(Number);
    expect(groupAlive(leader)).toBe(true);
    const start = Date.now();
    controller.abort("user abort");
    const result = await running;
    expect(result.status).toBe("aborted");
    // No live process in the group once `graceMs` has passed since the abort.
    expect(await groupGone(leader, Math.max(0, 400 - (Date.now() - start)) + 100)).toBe(true);
    expect(alive(sleeper)).toBe(false);
    expect(alive(stubborn)).toBe(false);
  } finally {
    await h.close();
  }
});

test.skipIf(!posix)("turn_end_and_graceful_shutdown_reap_the_group", async () => {
  // The vendor ends its turn, then exits on stdin close, leaving its children behind.
  const h = await harness({
    config: { graceMs: 300 },
    source: `${vendor(`write({type:'turn.done'});`)}
process.stdin.on('end',()=>process.exit(0));`,
    adapter: (base) => ({ ...base, open: () => [], configure: () => ({ args: [`${h.root}/pids`] }), abort: [] }),
  });
  try {
    const result = await h.session.run("go");
    expect(result.error).toBeUndefined();
    expect(result.status).toBe("completed");
    const [leader, sleeper, stubborn] = readFileSync(`${h.root}/pids`, "utf8").split(" ").map(Number);
    expect(await groupGone(leader, 300)).toBe(true);
    expect(alive(sleeper)).toBe(false);
    expect(alive(stubborn)).toBe(false);
  } finally {
    await h.close();
  }
});

test.skipIf(!posix)("signal_interrupt_reaches_the_leader_only_and_the_session_continues", async () => {
  let calls = 0;
  const endingTool = {
    name: "brainstorm_ask",
    parameters: { type: "object", properties: {} },
    endsRun: true,
    // The first call ends the run; the next run's call returns normally.
    execute: async () =>
      ++calls === 1
        ? { toolCallId: "t", name: "brainstorm_ask", value: "posted", endRun: { reason: "awaiting answers" } }
        : { toolCallId: "t", name: "brainstorm_ask", value: "answered" },
  };
  const h = await harness({
    config: { prismTools: ["brainstorm_ask"], graceMs: 400 },
    agent: { tools: { add: [endingTool] } },
    // A descendant records any SIGINT it gets; the leader ends its turn on SIGINT (the interrupt step).
    source: rpcSource(`const {spawn}=await import('node:child_process');const fs=await import('node:fs');const log=process.argv[2];
const child=spawn(process.execPath,['-e',"const fs=require('node:fs');process.on('SIGINT',()=>fs.appendFileSync(process.argv[1],'child-sigint;'));fs.appendFileSync(process.argv[1],'child-ready;');setInterval(()=>{},1e5)",log],{stdio:'ignore'});
while(!(fs.existsSync(log)&&fs.readFileSync(log,'utf8').includes('child-ready')))await new Promise(r=>setTimeout(r,10));
process.on('SIGINT',()=>{fs.appendFileSync(log,'leader-sigint;');done();});process.stdin.on('end',()=>process.exit(0));
const reply=await request('tool.call');if(!JSON.stringify(reply).includes('posted'))done();`),
    adapter: (base) => ({
      ...rpcAdapter(base),
      configure: () => ({ args: [`${h.root}/signals`] }),
      abort: [{ signal: "SIGINT" }, { signal: "SIGTERM" }],
      requests: {
        "tool.call": async ({ bridge }) =>
          String((await bridge.invoke({ type: "tool_call", id: "t", name: "brainstorm_ask", arguments: {} })).value),
      },
    }),
  });
  try {
    const first = await h.session.run("go");
    expect(first.error).toBeUndefined();
    expect(first.status).toBe("stopped");
    expect(first.stopReason).toBe("tool_end_run");
    const signals = readFileSync(`${h.root}/signals`, "utf8");
    expect(signals).toContain("leader-sigint");
    expect(signals).not.toContain("child-sigint");
    const next = await h.session.run("again");
    expect(next.error).toBeUndefined();
    expect(next.status).toBe("completed");
    expect(calls).toBe(2);
  } finally {
    await h.close();
  }
});
