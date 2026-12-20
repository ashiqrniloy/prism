import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { RELAY_DESCRIPTOR_FILE } from "../driver-kit/relay-protocol.js";

const CLI = fileURLToPath(new URL("../cli.ts", import.meta.url));

async function broker(onSocket: (socket: Socket) => void): Promise<{ dir: string; server: Server }> {
  const dir = await mkdtemp(join(tmpdir(), "prism-cli-relay-"));
  const socketPath = join(dir, "relay.sock");
  // Half-open, like the real broker: it answers after the relay has ended its side.
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    socket.on("error", () => undefined);
    onSocket(socket);
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  await writeFile(
    join(dir, RELAY_DESCRIPTOR_FILE),
    JSON.stringify({ version: 1, socket: socketPath, timeoutMs: 5000, failClosed: { exitCode: 2, stdout: "" } }),
  );
  return { dir, server };
}

function spawnRelay(dir: string): { child: ChildProcess; exited: Promise<number | null> } {
  const child = spawn(process.execPath, [CLI, "relay", "mcp", "--run", dir], { stdio: ["pipe", "pipe", "pipe"] });
  const exited = new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code)));
  return { child, exited };
}

/** Resolves the exit code, or `"running"` when the relay is still alive after `ms`. */
function exitWithin(exited: Promise<number | null>, ms: number): Promise<number | null | "running"> {
  return Promise.race([exited, new Promise<"running">((resolve) => setTimeout(() => resolve("running"), ms))]);
}

describe("prism relay mcp (process)", () => {
  it("relay_exits_when_broker_closes", async () => {
    let closedAt = 0;
    const { dir, server } = await broker((socket) => {
      socket.once("data", () => {
        closedAt = Date.now();
        socket.destroy();
      });
    });
    const { child, exited } = spawnRelay(dir);
    try {
      // The vendor writes a request and keeps stdin open.
      child.stdin?.write('{"jsonrpc":"2.0","id":1,"method":"ping"}\n');
      const code = await exitWithin(exited, 4000);
      assert.equal(code, 2);
      assert.ok(closedAt > 0);
      // The probe's bound is 100 ms; spawn and load jitter on a busy host get a wider margin here.
      assert.ok(Date.now() - closedAt < 1000, `relay exited ${Date.now() - closedAt} ms after the close`);
    } finally {
      child.kill("SIGKILL");
      server.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("relay_exits_zero_after_clean_end", async () => {
    const { dir, server } = await broker((socket) => {
      socket.setEncoding("utf8");
      let data = "";
      socket.on("data", (chunk: string) => {
        data += chunk;
      });
      // The client closed stdin: answer the request and end.
      socket.on("end", () => {
        assert.match(data, /"method":"ping"/);
        socket.end(`${JSON.stringify({ status: 200, body: '{"jsonrpc":"2.0","id":1,"result":{}}' })}\n`);
      });
    });
    const { child, exited } = spawnRelay(dir);
    let stdout = "";
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout += chunk;
    });
    try {
      child.stdin?.end('{"jsonrpc":"2.0","id":1,"method":"ping"}\n');
      assert.equal(await exitWithin(exited, 4000), 0);
      assert.equal(stdout, '{"jsonrpc":"2.0","id":1,"result":{}}\n');
    } finally {
      child.kill("SIGKILL");
      server.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
