import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgent, createMemorySessionStore } from "@arnilo/prism";
import { createProfiles, narrowSpec } from "@arnilo/prism/driver-kit";
import { packageConformance } from "@arnilo/prism/testing";
import { adapterDriver, processDriver } from "../index.js";
import { harness } from "./fixtures/harness.js";
import { rpcAdapter, rpcSource } from "./fixtures/rpc-adapter.js";
import { testAdapter } from "./fixtures/test-adapter.js";

const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test("large_frame_reaches_adapter_once", async () => {
  const payloadBytes = 1_572_864; // 1.5 MiB
  const expectedDigest = sha256("x".repeat(payloadBytes));

  // 1. Valid 1.5 MiB notification passes JSON-RPC defaults (8 MiB) and arrives intact once.
  {
    const seen: string[] = [];
    const h = await harness({
      adapter: (base) => ({
        ...rpcAdapter(base),
        decode(frame) {
          const obj = frame as { method?: unknown; params?: { message?: unknown } };
          if (obj.method === "activity" && typeof obj.params?.message === "string") {
            seen.push(obj.params.message);
            return { activity: [{ kind: "notice", level: "info", code: "large", message: "ok" }] };
          }
          return rpcAdapter(base).decode(frame);
        },
      }),
      source: rpcSource(`notice('large', 'x'.repeat(${payloadBytes})); done();`),
    });
    try {
      const result = await h.session.run("go");
      expect(result.error).toBeUndefined();
      expect(seen.length).toBe(1);
      expect(Buffer.byteLength(seen[0] ?? "", "utf8")).toBe(payloadBytes);
      expect(sha256(seen[0] ?? "")).toBe(expectedDigest);
    } finally {
      await h.close();
    }
  }

  // 2. Same 1.5 MiB frame fails JSONL defaults (1 MiB) with transport, limit, and remediation.
  {
    const h = await harness({
      source: `import {createInterface} from 'node:readline'; createInterface({input:process.stdin}).once('line',()=>{
 console.log(JSON.stringify({kind:'notice',level:'info',code:'large',message:'x'.repeat(${payloadBytes})}));
 console.log(JSON.stringify({type:'turn.done'}));
});`,
    });
    try {
      const result = await h.session.run("go");
      expect(result.error?.message).toContain("jsonl_line_too_long");
      expect(result.error?.message).toContain("jsonl-stream");
      expect(result.error?.message).toContain("1048576");
      expect(result.error?.message).toContain("raise maxLineBytes");
    } finally {
      await h.close();
    }
  }

  // 3. Explicit 1 MiB rejects the 1.5 MiB frame on BOTH transports.
  {
    const hRpc = await harness({
      adapter: rpcAdapter,
      config: { maxLineBytes: 1_048_576 },
      source: rpcSource(`notice('large', 'x'.repeat(${payloadBytes})); done();`),
    });
    try {
      const result = await hRpc.session.run("go");
      expect(result.error?.message).toContain("jsonl_line_too_long");
      expect(result.error?.message).toContain("json-rpc");
      expect(result.error?.message).toContain("1048576");
      expect(result.error?.message).toContain("raise maxLineBytes");
    } finally {
      await hRpc.close();
    }

    const hJsonl = await harness({
      config: { maxLineBytes: 1_048_576 },
      source: `import {createInterface} from 'node:readline'; createInterface({input:process.stdin}).once('line',()=>{
 console.log(JSON.stringify({kind:'notice',level:'info',code:'large',message:'x'.repeat(${payloadBytes})}));
 console.log(JSON.stringify({type:'turn.done'}));
});`,
    });
    try {
      const result = await hJsonl.session.run("go");
      expect(result.error?.message).toContain("jsonl_line_too_long");
      expect(result.error?.message).toContain("jsonl-stream");
      expect(result.error?.message).toContain("1048576");
      expect(result.error?.message).toContain("raise maxLineBytes");
    } finally {
      await hJsonl.close();
    }
  }

  // 4. Explicit 4 MiB delivers the 1.5 MiB frame intact once on BOTH transports.
  for (const transport of ["json-rpc", "jsonl-stream"] as const) {
    const seen: string[] = [];
    const h = await harness({
      config: { maxLineBytes: 4_194_304 },
      ...(transport === "json-rpc"
        ? {
            adapter: (base) => ({
              ...rpcAdapter(base),
              decode(frame) {
                const obj = frame as { method?: unknown; params?: { message?: unknown } };
                if (obj.method === "activity" && typeof obj.params?.message === "string") {
                  seen.push(obj.params.message);
                  return { activity: [{ kind: "notice", level: "info", code: "large", message: "ok" }] };
                }
                return rpcAdapter(base).decode(frame);
              },
            }),
            source: rpcSource(`notice('large', 'x'.repeat(${payloadBytes})); done();`),
          }
        : {
            adapter: (base) => ({
              ...base,
              decode(frame) {
                const obj = frame as { kind?: unknown; message?: unknown };
                if (obj.kind === "notice" && typeof obj.message === "string") {
                  seen.push(obj.message);
                  return { activity: [{ kind: "notice", level: "info", code: "large", message: "ok" }] };
                }
                return base.decode(frame);
              },
            }),
            source: `import {createInterface} from 'node:readline'; createInterface({input:process.stdin}).once('line',()=>{
 console.log(JSON.stringify({kind:'notice',level:'info',code:'large',message:'x'.repeat(${payloadBytes})}));
 console.log(JSON.stringify({type:'turn.done'}));
});`,
          }),
    });
    try {
      const result = await h.session.run("go");
      expect(result.error).toBeUndefined();
      expect(seen.length).toBe(1);
      expect(Buffer.byteLength(seen[0] ?? "", "utf8")).toBe(payloadBytes);
      expect(sha256(seen[0] ?? "")).toBe(expectedDigest);
    } finally {
      await h.close();
    }
  }
});

test("oversized_reply_settles_open_and_run", async () => {
  const over8MiB = 8_388_608 + 64;
  const pidDir = mkdtempSync(join(tmpdir(), "pd-oversize-pid-"));
  try {
    // Case 1: oversized reply during open (initialize).
    {
      const pidFile = join(pidDir, "open.pid");
      const h = await harness({
        adapter: rpcAdapter,
        source: `import {writeFileSync} from 'node:fs'; import {createInterface} from 'node:readline';
writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
createInterface({input:process.stdin}).on('line', line => {
  const m = JSON.parse(line);
  if (m.method === 'initialize') {
    console.log(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { blob: 'O'.repeat(${over8MiB}) } }));
  }
});`,
      });
      try {
        const started = Date.now();
        const result = await h.session.run("go");
        expect(Date.now() - started).toBeLessThan(10_000);
        expect(result.error?.message).toContain("jsonl_line_too_long");
        expect(result.error?.message).toContain("json-rpc");
        expect(result.error?.message).toContain("8388608");
        expect(result.error?.message).toContain("raise maxLineBytes");
        expect(result.error?.message).not.toContain("json-rpc peer closed");
        const pid = Number(readFileSync(pidFile, "utf8").trim());
        expect(isAlive(pid)).toBe(false);
      } finally {
        await h.close();
      }
    }

    // Case 2: oversized response to turn.start followed by a valid turn.completed frame.
    {
      const pidFile = join(pidDir, "response.pid");
      const h = await harness({
        adapter: rpcAdapter,
        source: `import {writeFileSync} from 'node:fs'; import {createInterface} from 'node:readline';
writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
const write = x => console.log(JSON.stringify(x));
createInterface({input:process.stdin}).on('line', line => {
  const m = JSON.parse(line);
  if (m.method === 'initialize') { write({jsonrpc:'2.0',id:m.id,result:{initialized:true}}); return; }
  if (m.method === 'thread.start') { write({jsonrpc:'2.0',id:m.id,result:{thread:'thread-1'}}); return; }
  if (m.method === 'turn.start') {
    write({ jsonrpc: '2.0', id: m.id, result: { blob: 'R'.repeat(${over8MiB}) } });
    write({ jsonrpc: '2.0', method: 'turn.completed', params: {} });
  }
});`,
      });
      try {
        const started = Date.now();
        const result = await h.session.run("go");
        expect(Date.now() - started).toBeLessThan(10_000);
        expect(result.error?.message).toContain("jsonl_line_too_long");
        expect(result.error?.message).toContain("json-rpc");
        expect(result.error?.message).toContain("8388608");
        expect(result.error?.message).toContain("raise maxLineBytes");
        expect(result.error?.message).not.toContain("json-rpc peer closed");
        const pid = Number(readFileSync(pidFile, "utf8").trim());
        expect(isAlive(pid)).toBe(false);
      } finally {
        await h.close();
      }
    }

    // Case 3: oversized notification followed by a valid turn.completed frame.
    {
      const pidFile = join(pidDir, "notify.pid");
      const h = await harness({
        adapter: rpcAdapter,
        source: `import {writeFileSync} from 'node:fs';
writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
${rpcSource(`write({ jsonrpc: '2.0', method: 'item/commandExecution/outputDelta', params: { delta: 'N'.repeat(${over8MiB}) } }); done();`)}`,
      });
      try {
        const started = Date.now();
        const result = await h.session.run("go");
        expect(Date.now() - started).toBeLessThan(10_000);
        expect(result.error?.message).toContain("jsonl_line_too_long");
        expect(result.error?.message).toContain("json-rpc");
        expect(result.error?.message).toContain("8388608");
        expect(result.error?.message).toContain("raise maxLineBytes");
        expect(result.error?.message).toContain("item/commandExecution/outputDelta");
        expect(result.error?.message).not.toContain("json-rpc peer closed");
        const pid = Number(readFileSync(pidFile, "utf8").trim());
        expect(isAlive(pid)).toBe(false);
      } finally {
        await h.close();
      }
    }
  } finally {
    rmSync(pidDir, { recursive: true, force: true });
  }
});

test("line_limit_boundaries", async () => {
  // Exact 1024-byte cap passes and 1025-byte cap+1 fails on both transports.
  const exactLine = (bytes: number, rpc: boolean): string => {
    const prefix = rpc
      ? '{"jsonrpc":"2.0","method":"activity","params":{"kind":"notice","level":"info","code":"b","message":"'
      : '{"kind":"notice","level":"info","code":"b","message":"';
    const suffix = rpc ? '"}}' : '"}';
    const fill = bytes - Buffer.byteLength(prefix + suffix, "utf8");
    return `${prefix}${"a".repeat(fill)}${suffix}`;
  };

  for (const rpc of [false, true]) {
    const okLine = exactLine(1024, rpc);
    expect(Buffer.byteLength(okLine, "utf8")).toBe(1024);
    const badLine = exactLine(1025, rpc);
    expect(Buffer.byteLength(badLine, "utf8")).toBe(1025);

    const hOk = await harness({
      ...(rpc ? { adapter: rpcAdapter } : {}),
      config: { maxLineBytes: 1024, maxBufferedFrameBytes: 1024 },
      source: rpc
        ? rpcSource(`process.stdout.write(${JSON.stringify(`${okLine}\n`)}); done();`)
        : `import {createInterface} from 'node:readline'; createInterface({input:process.stdin}).once('line',()=>{ process.stdout.write(${JSON.stringify(`${okLine}\n`)}); console.log(JSON.stringify({type:'turn.done'})); });`,
    });
    try {
      expect((await hOk.session.run("go")).error).toBeUndefined();
    } finally {
      await hOk.close();
    }

    const hBad = await harness({
      ...(rpc ? { adapter: rpcAdapter } : {}),
      config: { maxLineBytes: 1024, maxBufferedFrameBytes: 1024 },
      source: rpc
        ? rpcSource(`process.stdout.write(${JSON.stringify(`${badLine}\n`)}); done();`)
        : `import {createInterface} from 'node:readline'; createInterface({input:process.stdin}).once('line',()=>{ process.stdout.write(${JSON.stringify(`${badLine}\n`)}); console.log(JSON.stringify({type:'turn.done'})); });`,
    });
    try {
      const result = await hBad.session.run("go");
      expect(result.error?.message).toContain("jsonl_line_too_long");
      expect(result.error?.message).toContain("1024");
    } finally {
      await hBad.close();
    }
  }

  // Split multibyte UTF-8 sequence across chunks (exact cap passes, cap+1 fails) and unterminated missing newline fails.
  {
    // 4-byte UTF-8 emoji '😀' split 2 bytes + 2 bytes across two writes.
    const prefix = '{"kind":"notice","level":"info","code":"mb","message":"';
    const suffix = '"}';
    const overhead = Buffer.byteLength(prefix + suffix, "utf8");
    const exactFill = 1024 - overhead - 4;
    const hExact = await harness({
      config: { maxLineBytes: 1024, maxBufferedFrameBytes: 1024 },
      source: `import {createInterface} from 'node:readline'; createInterface({input:process.stdin}).once('line', async () => {
  const b = Buffer.from(${JSON.stringify(`${prefix}${"a".repeat(exactFill)}😀${suffix}\n`)}, 'utf8');
  const splitAt = ${Buffer.byteLength(prefix, "utf8") + exactFill + 2};
  process.stdout.write(b.subarray(0, splitAt));
  await new Promise(r => setTimeout(r, 10));
  process.stdout.write(b.subarray(splitAt));
  console.log(JSON.stringify({type:'turn.done'}));
});`,
    });
    try {
      expect((await hExact.session.run("go")).error).toBeUndefined();
    } finally {
      await hExact.close();
    }

    const overFill = 1025 - overhead - 4;
    const hOver = await harness({
      config: { maxLineBytes: 1024, maxBufferedFrameBytes: 1024 },
      source: `import {createInterface} from 'node:readline'; createInterface({input:process.stdin}).once('line', async () => {
  const b = Buffer.from(${JSON.stringify(`${prefix}${"a".repeat(overFill)}😀${suffix}\n`)}, 'utf8');
  const splitAt = ${Buffer.byteLength(prefix, "utf8") + overFill + 2};
  process.stdout.write(b.subarray(0, splitAt));
  await new Promise(r => setTimeout(r, 10));
  process.stdout.write(b.subarray(splitAt));
  console.log(JSON.stringify({type:'turn.done'}));
});`,
    });
    try {
      const result = await hOver.session.run("go");
      expect(result.error?.message).toContain("jsonl_line_too_long");
      expect(result.error?.message).toContain("1024");
    } finally {
      await hOver.close();
    }

    // Missing newline (unterminated input) over cap fails.
    const hUnterminated = await harness({
      config: { maxLineBytes: 1024, maxBufferedFrameBytes: 1024 },
      source: `import {createInterface} from 'node:readline'; createInterface({input:process.stdin}).once('line', () => {
  process.stdout.write('z'.repeat(1025));
  process.exit(0);
});`,
    });
    try {
      const result = await hUnterminated.session.run("go");
      expect(result.error?.message).toContain("jsonl_line_too_long");
      expect(result.error?.message).toContain("1024");
    } finally {
      await hUnterminated.close();
    }
  }

  // Schema rejections and buffer < line-cap refusal BEFORE probe or spawn.
  const sentinelDir = mkdtempSync(join(tmpdir(), "pd-nospawn-"));
  const probeMarker = join(sentinelDir, "probed");
  const probeBinary = join(sentinelDir, "bin.mjs");
  writeFileSync(
    probeBinary,
    `import {writeFileSync} from 'node:fs'; writeFileSync(${JSON.stringify(probeMarker)}, 'yes'); console.log('1.2.3');`,
  );
  try {
    const baseSentinel = testAdapter([process.execPath, probeBinary]);
    const profiles = createProfiles({ root: sentinelDir, driver: adapterDriver(rpcAdapter(baseSentinel)) });
    await profiles.create("me");
    const runBad = async (config: Record<string, unknown>, rpc = true) => {
      const base = testAdapter([process.execPath, probeBinary]);
      const adapter = rpc ? rpcAdapter(base) : base;
      await createAgent({
        slots: { store: createMemorySessionStore() },
        packages: [processDriver(adapter)({ name: "worker", profile: "me", profilesRoot: sentinelDir, ...config })],
      });
    };

    // Invalid numbers: fractional, 1023, above 64 MiB ceiling.
    await expect(runBad({ maxLineBytes: 2048.5 })).rejects.toThrow(/maxLineBytes/);
    await expect(runBad({ maxLineBytes: 1023 })).rejects.toThrow(/maxLineBytes/);
    await expect(runBad({ maxLineBytes: 64 * 1024 * 1024 + 1 })).rejects.toThrow(/maxLineBytes/);

    // Effective buffer smaller than effective line cap fails at setup with driver_definition_invalid before probe/spawn.
    await expect(runBad({ maxBufferedFrameBytes: 16_384 }, true)).rejects.toThrow(/driver_definition_invalid/);
    await expect(runBad({ maxLineBytes: 16_777_216 }, true)).rejects.toThrow(/driver_definition_invalid/);
    await expect(runBad({ maxLineBytes: 4096, maxBufferedFrameBytes: 2048 }, false)).rejects.toThrow(/driver_definition_invalid/);
    expect(existsSync(probeMarker)).toBe(false);

    // Ceiling 64 MiB with matching buffer is accepted.
    const base64 = testAdapter([process.execPath, probeBinary]);
    const adapter64 = rpcAdapter(base64);
    const agent64 = await createAgent({
      slots: { store: createMemorySessionStore() },
      packages: [
        processDriver(adapter64)({
          name: "worker",
          profile: "me",
          profilesRoot: sentinelDir,
          maxLineBytes: 67_108_864,
          maxBufferedFrameBytes: 67_108_864,
        }),
      ],
    });
    await agent64.dispose();
  } finally {
    rmSync(sentinelDir, { recursive: true, force: true });
  }

  // Untrusted override: project manifest cannot set maxLineBytes or maxBufferedFrameBytes; user scope is allowed;
  // ExternalAgentSpec / narrowSpec cannot raise caps.
  {
    const base = testAdapter([process.execPath]);
    const manifestDir = mkdtempSync(join(tmpdir(), "pd-manifest-"));
    try {
      for (const adapter of [base, rpcAdapter(base)]) {
        const pkg = processDriver(adapter);
        expect(pkg.config?.properties?.maxLineBytes?.["x-prism-authority"]).toBe(true);
        expect(pkg.config?.properties?.maxBufferedFrameBytes?.["x-prism-authority"]).toBe(true);
        const profiles = createProfiles({ root: manifestDir, driver: adapterDriver(adapter) });
        if (adapter === base) await profiles.create("me");
        const report = await packageConformance(pkg, {
          config: { name: "worker", profile: "me", profilesRoot: manifestDir },
        });
        const authority = report.checks.find((check) => check.name === "authority_fields_refused_from_project");
        expect(authority?.ok).toBe(true);
      }

      // Host packageConfig layer can raise both caps cleanly.
      const rpcPkg = processDriver(rpcAdapter(base));
      const hostAgent = await createAgent({
        slots: { store: createMemorySessionStore() },
        packages: [rpcPkg({ name: "worker", profile: "me", profilesRoot: manifestDir })],
        packageConfig: {
          [rpcPkg.name]: { maxLineBytes: 16_777_216, maxBufferedFrameBytes: 16_777_216 },
        },
      });
      await hostAgent.dispose();
    } finally {
      rmSync(manifestDir, { recursive: true, force: true });
    }

    // narrowSpec never carries or raises line limits.
    const narrowed = narrowSpec(
      { name: "worker", profile: "me" },
      { limits: { maxTurns: 2 }, maxLineBytes: 67_108_864 } as never,
      rpcAdapter(base).descriptor,
    );
    expect("maxLineBytes" in narrowed).toBe(false);
    expect("maxBufferedFrameBytes" in narrowed).toBe(false);
  }

  // Clay's 16 MiB pair delivers a 9 MiB JSON-RPC notification intact.
  {
    const nineMiB = 9 * 1024 * 1024;
    let receivedLen = 0;
    const h = await harness({
      adapter: (base) => ({
        ...rpcAdapter(base),
        decode(frame) {
          const obj = frame as { method?: unknown; params?: { message?: unknown } };
          if (obj.method === "activity" && typeof obj.params?.message === "string") {
            receivedLen = Buffer.byteLength(obj.params.message, "utf8");
            return { activity: [{ kind: "notice", level: "info", code: "clay", message: "ok" }] };
          }
          return rpcAdapter(base).decode(frame);
        },
      }),
      config: { maxLineBytes: 16_777_216, maxBufferedFrameBytes: 16_777_216 },
      source: rpcSource(`notice('clay', 'c'.repeat(${nineMiB})); done();`),
    });
    try {
      const result = await h.session.run("go");
      expect(result.error).toBeUndefined();
      expect(receivedLen).toBe(nineMiB);
    } finally {
      await h.close();
    }
  }
});

test("oversize_diagnostics_are_safe", async () => {
  const payloadSecret = "PRISM_OVERSIZE_PAYLOAD_SECRET_94821";
  const methodSecret = "PRISM_OVERSIZE_METHOD_SECRET_77319";

  // 1. Safe recognized public method with secret sentinel in payload.
  {
    const h = await harness({
      adapter: (base) => ({
        ...rpcAdapter(base),
        configure: () => ({ env: { SECRET_ENV: payloadSecret }, secretEnv: ["SECRET_ENV"] }),
      }),
      config: { capture: "all", maxLineBytes: 2048, maxBufferedFrameBytes: 2048 },
      source: rpcSource(
        `write({ jsonrpc: '2.0', method: 'item/commandExecution/outputDelta', params: { secret: '${payloadSecret}', pad: 'P'.repeat(4096) } }); done();`,
      ),
    });
    try {
      const result = await h.session.run("go");
      const entries = await h.store.list(h.session.id);
      const serialized = JSON.stringify({ result, events: h.events, inspection: h.inspection(), agent: h.agent.inspect(), entries });
      expect(result.error?.message).toContain("jsonl_line_too_long");
      expect(result.error?.message).toContain("json-rpc");
      expect(result.error?.message).toContain("2048");
      expect(result.error?.message).toContain("raise maxLineBytes");
      expect(result.error?.message).toContain("item/commandExecution/outputDelta");
      expect(serialized).not.toContain(payloadSecret);
      expect(serialized).not.toContain("P".repeat(64));
    } finally {
      await h.close();
    }
  }

  // 2. Unknown/arbitrary method carrying an UNDECLARED secret sentinel in method and payload.
  {
    const h = await harness({
      adapter: rpcAdapter,
      config: { capture: "all", maxLineBytes: 2048, maxBufferedFrameBytes: 2048 },
      source: rpcSource(
        `write({ jsonrpc: '2.0', method: 'vendor/${methodSecret}', params: { secret: '${payloadSecret}', pad: 'Q'.repeat(4096) } }); done();`,
      ),
    });
    try {
      const result = await h.session.run("go");
      const entries = await h.store.list(h.session.id);
      const serialized = JSON.stringify({ result, events: h.events, inspection: h.inspection(), agent: h.agent.inspect(), entries });
      expect(result.error?.message).toContain("jsonl_line_too_long");
      expect(result.error?.message).toContain("json-rpc");
      expect(result.error?.message).toContain("2048");
      expect(result.error?.message).toContain("raise maxLineBytes");
      expect(serialized).not.toContain(methodSecret);
      expect(serialized).not.toContain(payloadSecret);
      expect(serialized).not.toContain("Q".repeat(64));
    } finally {
      await h.close();
    }
  }

  // 3. Nested "method" inside "params" is never mistaken for a top-level method.
  {
    const h = await harness({
      adapter: rpcAdapter,
      config: { capture: "all", maxLineBytes: 2048, maxBufferedFrameBytes: 2048 },
      source: rpcSource(
        `write({ jsonrpc: '2.0', params: { method: 'activity', secret: '${payloadSecret}', pad: 'M'.repeat(4096) } }); done();`,
      ),
    });
    try {
      const result = await h.session.run("go");
      expect(result.error?.message).toContain("jsonl_line_too_long");
      expect(result.error?.message).not.toContain("method activity");
      expect(JSON.stringify(result)).not.toContain(payloadSecret);
    } finally {
      await h.close();
    }
  }

  // 4. JSONL-stream oversize with secret sentinel under capture: "all".
  {
    const h = await harness({
      config: { capture: "all", maxLineBytes: 2048, maxBufferedFrameBytes: 2048 },
      source: `import {createInterface} from 'node:readline'; createInterface({input:process.stdin}).once('line',()=>{
 console.log(JSON.stringify({kind:'notice',level:'info',code:'sec',message:'${payloadSecret}' + 'S'.repeat(4096)}));
 console.log(JSON.stringify({type:'turn.done'}));
});`,
    });
    try {
      const result = await h.session.run("go");
      const entries = await h.store.list(h.session.id);
      const serialized = JSON.stringify({ result, events: h.events, inspection: h.inspection(), agent: h.agent.inspect(), entries });
      expect(result.error?.message).toContain("jsonl_line_too_long");
      expect(result.error?.message).toContain("jsonl-stream");
      expect(result.error?.message).toContain("2048");
      expect(result.error?.message).toContain("raise maxLineBytes");
      expect(serialized).not.toContain(payloadSecret);
      expect(serialized).not.toContain("S".repeat(64));
    } finally {
      await h.close();
    }
  }
});
