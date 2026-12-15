import { expect, test } from "bun:test";
import type { AgentAdapter } from "../adapter.js";
import { harness } from "./fixtures/harness.js";

/** A vendor that runs the hook once, prints the relay's answer and the relay descriptor, then ends the turn. */
const vendor = `import {readFileSync} from 'node:fs'; import {spawnSync} from 'node:child_process'; import {createInterface} from 'node:readline';
createInterface({input:process.stdin}).once('line',()=>{
 const descriptor=readFileSync(process.argv[3]+'/relay.json','utf8');
 const answer=spawnSync(process.argv[2],{input:'gate',encoding:'utf8',shell:true});
 console.log(JSON.stringify({kind:'notice',level:'info',code:'answer',message:JSON.stringify({stdout:answer.stdout,descriptor:JSON.parse(descriptor)})}));
 console.log(JSON.stringify({type:'turn.done'}));
});`;

function gatedAdapter(bounds: { timeoutMs?: number; decisionTimeoutMs?: number }) {
  return (a: AgentAdapter): AgentAdapter => ({
    ...a,
    configure: (_, ctx) => ({ args: [ctx.hook.command, ctx.runDir.path] }),
    hooks: {
      failClosed: { exitCode: 0, stdout: "fail-closed" },
      codec: {
        decode: () => ({ kind: "pre-tool", request: { toolCallId: "t", name: "write", args: {}, effects: ["write"] } }),
        encode: (answer) => ({ exitCode: 0, stdout: "allow" in answer && answer.allow ? "allowed" : "denied" }),
      },
      ...bounds,
    },
  });
}

/** The approval: a `tool.call` hook that answers allow after `delayMs`. */
const slowApproval = (delayMs: number) => ({
  hooks: (hooks: { on(name: "tool.call", fn: () => Promise<"allow">): void }) => {
    hooks.on("tool.call", () => new Promise<"allow">((resolve) => setTimeout(() => resolve("allow"), delayMs)));
  },
});

/** The events as text, with the vendor's notice unescaped so its JSON reads plainly. */
async function runWith(bounds: { timeoutMs?: number; decisionTimeoutMs?: number }, delayMs: number): Promise<string> {
  const h = await harness({ source: vendor, adapter: gatedAdapter(bounds), agent: slowApproval(delayMs) as never });
  try {
    expect((await h.session.run("go")).error).toBeUndefined();
    return JSON.stringify(h.events).replaceAll('\\"', '"');
  } finally {
    await h.close();
  }
}

test("slow_approval_within_decision_bound_is_used", async () => {
  // The transport bound (100 ms) is far below the approval time; the decision bound covers it.
  expect(await runWith({ timeoutMs: 100, decisionTimeoutMs: 5_000 }, 400)).toContain('"stdout":"allowed"');
});

test("decision_past_its_bound_fails_closed", async () => {
  expect(await runWith({ timeoutMs: 100, decisionTimeoutMs: 200 }, 1_000)).toContain('"stdout":"fail-closed"');
});

test("transport_timeout_still_five_seconds", async () => {
  // Defaults: 5 s transport, 600 s decision; the relay outwaits both.
  const events = await runWith({}, 0);
  expect(events).toContain('"stdout":"allowed"');
  expect(events).toContain('"timeoutMs":605000');
});

test("invalid_decision_timeout_is_rejected", async () => {
  await expect(harness({ source: vendor, adapter: gatedAdapter({ decisionTimeoutMs: 0 }) })).rejects.toThrow(/hooks/);
});
