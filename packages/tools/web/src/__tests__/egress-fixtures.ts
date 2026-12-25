/** Shared by the egress tests: a scripted agent with a recording ledger, and a `CONNECT` proxy in front of a local TLS server. */
import { createSign, generateKeyPairSync } from "node:crypto";
import { createServer as createHttpServer, type RequestListener } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { type AddressInfo, connect, createServer as createTcpServer, type Server, type Socket } from "node:net";
import * as tls from "node:tls";
import {
  type AgentEvent,
  type AgentEventRecord,
  createAgent,
  definePackage,
  type JsonObject,
  type OwnershipScope,
  type RunLedger,
  type RunOptions,
} from "@arnilo/prism";
import { providerDone, providerTextDelta, providerToolCall, toolCallContent } from "@arnilo/prism/testing";
import toolsWeb, { type ToolsWebConfig, type WebEgressEntry } from "../index.js";

/** A public address nothing here listens on: only a proxy can lead to an answer. */
export const TARGET = "https://93.184.216.34";

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as AddressInfo).port;
}

/** A plain HTTP server on loopback, for `egress.allowLoopback`. */
export async function localSite(handler: RequestListener) {
  const server = createHttpServer(handler);
  const port = await listen(server);
  return {
    origin: `http://127.0.0.1:${port}`,
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}

/** The TLS server behind the proxies. Its certificate is trusted by the whole process until `close`. */
export async function tlsTarget(handler: RequestListener) {
  const authorities = tls.getCACertificates("default");
  const certificate = selfSigned(["target.test", "93.184.216.34"]);
  tls.setDefaultCACertificates([...authorities, certificate.cert]);
  const server = createHttpsServer(certificate, handler);
  const port = await listen(server);
  const proxies: Server[] = [];
  return {
    /** A proxy that opens every tunnel to this server, or answers `reply` instead. `heads` has the CONNECT requests. */
    async proxy(reply?: string) {
      const heads: string[] = [];
      const proxy = createTcpServer((socket: Socket) => {
        socket.on("error", () => socket.destroy());
        socket.once("data", (chunk: Buffer) => {
          heads.push(chunk.toString("latin1"));
          if (reply !== undefined) return void socket.end(reply);
          const upstream = connect(port, "127.0.0.1", () => {
            socket.write("HTTP/1.1 200 Connection established\r\n\r\n");
            socket.pipe(upstream).pipe(socket);
          });
          upstream.on("error", () => socket.destroy());
          socket.on("close", () => upstream.destroy());
        });
      });
      proxies.push(proxy);
      return { url: `http://127.0.0.1:${await listen(proxy)}`, heads };
    },
    close() {
      tls.setDefaultCACertificates(authorities);
      for (const proxy of proxies) proxy.close();
      server.closeAllConnections();
      server.close();
    },
  };
}

export interface ScriptedCall {
  readonly tool: string;
  readonly args: JsonObject;
}

/** One agent with the web package. Each run makes the given tool calls, one per turn. */
export async function webAgent(config: Omit<ToolsWebConfig, "backend">) {
  const records: AgentEventRecord[] = [];
  const events: AgentEvent[] = [];
  const queue: ScriptedCall[] = [];
  let turn = 0;
  // Only `appendEvent` matters here; every other ledger method accepts and forgets.
  const ledger = new Proxy({} as RunLedger, {
    get: (_target, method) =>
      method === "then"
        ? undefined
        : async (record: AgentEventRecord) => {
            if (method === "appendEvent") records.push(record);
          },
  });
  const agent = await createAgent({
    model: { provider: "mock", model: "m" },
    runLedger: ledger,
    packages: [
      definePackage({
        name: "@test/scripted-model",
        version: "0.0.0",
        requires: { api: 3 },
        setup(prism) {
          prism.providers.register({
            id: "mock",
            async *generate() {
              const call = queue.shift();
              turn += 1;
              yield call ? providerToolCall(toolCallContent(`call-${turn}`, call.tool, call.args)) : providerTextDelta("done");
              yield providerDone();
            },
          });
        },
      }),
      toolsWeb({ backend: "native", ...config }),
    ],
  });
  return {
    agent,
    records,
    events,
    /** The `web.fetch` entries in the ledger, in order. */
    entries: () =>
      records.flatMap(({ event }) =>
        event.type === "package.event" && event.name === "web.fetch" ? [event.data as unknown as WebEgressEntry] : [],
      ),
    async run(
      calls: readonly ScriptedCall[],
      options: { readonly session?: string; readonly ownership?: OwnershipScope; readonly run?: RunOptions } = {},
    ) {
      queue.push(...calls);
      const session = await agent.session({
        id: options.session ?? "s1",
        create: true,
        ...(options.ownership === undefined ? {} : { ownership: options.ownership }),
      });
      const seen = (async () => {
        for await (const event of session.subscribe()) events.push(event);
      })();
      const result = await session.run("go", options.run);
      await session.close();
      await seen;
      return result;
    },
  };
}

function der(tag: number, ...content: readonly Uint8Array[]): Buffer {
  const body = Buffer.concat(content);
  const size = body.length;
  const length = size < 128 ? [size] : size < 256 ? [0x81, size] : [0x82, size >> 8, size & 255];
  return Buffer.concat([Buffer.from([tag, ...length]), body]);
}

/** A self-signed certificate for `names`, made here so that no private key is stored in the repository. */
export function selfSigned(names: readonly string[]): { readonly key: string; readonly cert: string } {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const bytes = (...values: number[]) => Uint8Array.from(values);
  const algorithm = der(0x30, der(0x06, bytes(0x2a, 0x86, 0x48, 0xce, 0x3d, 4, 3, 2)));
  const subject = der(0x30, der(0x31, der(0x30, der(0x06, bytes(0x55, 4, 3)), der(0x0c, Buffer.from(names[0] ?? "")))));
  const time = (offset: number) => {
    const digits = new Date(Date.now() + offset).toISOString().replace(/[-:T]/g, "");
    return der(0x17, Buffer.from(`${digits.slice(2, 14)}Z`));
  };
  const entries = names.map((name) =>
    /^[\d.]+$/.test(name) ? der(0x87, bytes(...name.split(".").map(Number))) : der(0x82, Buffer.from(name)),
  );
  const altName = der(0xa3, der(0x30, der(0x30, der(0x06, bytes(0x55, 0x1d, 0x11)), der(0x04, der(0x30, ...entries)))));
  const signed = der(
    0x30,
    der(0xa0, der(0x02, bytes(2))),
    der(0x02, bytes(1)),
    algorithm,
    subject,
    der(0x30, time(-86_400_000), time(86_400_000)),
    subject,
    publicKey.export({ type: "spki", format: "der" }),
    altName,
  );
  const signature = createSign("sha256").update(signed).sign(privateKey);
  const base64 = der(0x30, signed, algorithm, der(0x03, bytes(0), signature)).toString("base64");
  return {
    key: String(privateKey.export({ type: "pkcs8", format: "pem" })),
    cert: `-----BEGIN CERTIFICATE-----\n${base64.replace(/.{64}/g, "$&\n")}\n-----END CERTIFICATE-----\n`,
  };
}
