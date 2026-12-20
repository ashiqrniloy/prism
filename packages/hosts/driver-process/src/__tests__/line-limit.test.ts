import { expect, test } from "bun:test";
import { harness } from "./fixtures/harness.js";
import { rpcAdapter, rpcSource } from "./fixtures/rpc-adapter.js";

const notice = (code: string) => `console.log(JSON.stringify({kind:'notice',level:'info',code:'${code}',message:'ok'}));`;
const rawEvents = (events: readonly unknown[]) =>
  events.filter((event: any) => event.name === "agent.raw" || event.data?.kind === "raw").map((event) => JSON.stringify(event));

test("oversize_line_is_reported_and_reading_continues", async () => {
  // A vendor writes one 2 MiB line (a base64 screenshot) between two normal lines.
  const h = await harness({
    source: `import {createInterface} from 'node:readline'; createInterface({input:process.stdin}).once('line',()=>{
 ${notice("before")} console.log('A'.repeat(2*1024*1024)); ${notice("after")} console.log(JSON.stringify({type:'turn.done'}));
});`,
    config: { capture: "all" },
  });
  try {
    expect((await h.session.run("go")).error).toBeUndefined();
    const text = JSON.stringify(h.events);
    expect(text).toContain("before");
    expect(text).toContain("after");
    const raws = rawEvents(h.events);
    expect(raws.some((raw) => raw.includes("<line over 1048576 bytes>"))).toBe(true);
    expect(text).not.toContain("A".repeat(300));
  } finally {
    await h.close();
  }
});

test("max_line_bytes_config_is_honored", async () => {
  // 4 KiB lines pass by default; with maxLineBytes 2048 the same line is reported invalid and reading continues.
  const source = `import {createInterface} from 'node:readline'; createInterface({input:process.stdin}).once('line',()=>{
 console.log(JSON.stringify({kind:'notice',level:'info',code:'big',message:'B'.repeat(4096)})); ${notice("after")} console.log(JSON.stringify({type:'turn.done'}));
});`;
  const h = await harness({ source, config: { capture: "all", maxLineBytes: 2048 } });
  try {
    expect((await h.session.run("go")).error).toBeUndefined();
    const text = JSON.stringify(h.events);
    expect(text).toContain("after");
    expect(text).not.toContain("B".repeat(4096));
    expect(rawEvents(h.events).some((raw) => raw.includes("<line over 2048 bytes>"))).toBe(true);
  } finally {
    await h.close();
  }
});

test("max_line_bytes_above_the_ceiling_is_rejected", async () => {
  await expect(harness({ source: "", config: { maxLineBytes: 64 * 1024 * 1024 + 1 } })).rejects.toThrow(/maxLineBytes/);
});

test("json_rpc_oversize_line_is_reported_and_reading_continues", async () => {
  const h = await harness({
    adapter: rpcAdapter,
    source: rpcSource("console.log('C'.repeat(4096));notice('after','ok');done();"),
    config: { capture: "all", maxLineBytes: 2048 },
  });
  try {
    expect((await h.session.run("go")).error).toBeUndefined();
    expect(JSON.stringify(h.events)).toContain("after");
    expect(rawEvents(h.events).some((raw) => raw.includes("<line over 2048 bytes>"))).toBe(true);
  } finally {
    await h.close();
  }
});
