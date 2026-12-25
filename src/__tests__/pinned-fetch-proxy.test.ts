import { afterAll, afterEach, beforeAll, describe, it } from "bun:test";
import assert from "node:assert/strict";
import { createSign, generateKeyPairSync } from "node:crypto";
import { createServer as createHttpsServer, type Server as HttpsServer } from "node:https";
import { type AddressInfo, createServer as createTcpServer, connect as netConnect, type Server, type Socket } from "node:net";
import * as tls from "node:tls";
import { MediaContentError } from "../content.js";
import { type PinnedProxy, pinnedFetch, requestPinned, resolvePinnedAddress, resolvePinnedProxy } from "../net/index.js";

/** A public address nothing here listens on: only the proxy can lead to an answer. */
const TARGET_ADDRESS = { address: "93.184.216.34", family: 4 as const };
const CREDENTIAL = "acme-user:hunter2-proxy-secret";
const OPEN = "HTTP/1.1 200 Connection established\r\n\r\n";

function der(tag: number, ...content: readonly Uint8Array[]): Buffer {
  const body = Buffer.concat(content);
  const size = body.length;
  const length = size < 128 ? [size] : size < 256 ? [0x81, size] : [0x82, size >> 8, size & 255];
  return Buffer.concat([Buffer.from([tag, ...length]), body]);
}

/** A self-signed certificate for `names`, made here so that no private key is stored in the repository. */
function selfSigned(names: readonly string[]): { readonly key: string; readonly cert: string } {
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

const certificate = selfSigned(["target.test", "proxy.test", "93.184.216.34"]);
const BIG = 4 * 1024 * 1024;

interface FakeProxy {
  readonly pinned: PinnedProxy;
  /** The CONNECT request of each connection, in order. */
  readonly heads: string[];
  readonly open: Set<Socket>;
}

/** How the proxy answers CONNECT: open the tunnel to the TLS server below, or write `reply` and do nothing more. */
type Reply = { readonly tunnel: true } | { readonly reply: string; readonly end?: boolean };

describe("pinned request through a CONNECT proxy", () => {
  let target: HttpsServer;
  let targetPort = 0;
  const servers: Server[] = [];
  const authorities = tls.getCACertificates("default");

  beforeAll(async () => {
    // Process-wide, and restored below: the transport has no option for a private CA.
    tls.setDefaultCACertificates([...authorities, certificate.cert]);
    target = createHttpsServer(certificate, (request, response) => {
      if (request.url === "/big") return void response.end(Buffer.alloc(BIG, 1));
      if (request.url === "/hang") return;
      if (request.url === "/slow-body") return void response.write("start");
      if (request.url?.startsWith("/status/"))
        return void request.socket.end(`HTTP/1.1 ${request.url.slice(8)} X\r\nContent-Length: 2\r\n\r\nok`);
      if (request.url === "/redirect") return void response.writeHead(302, { location: "https://elsewhere.test/" }).end();
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        response.setHeader("content-type", "application/json");
        response.end(
          JSON.stringify({
            host: request.headers.host,
            sni: (request.socket as tls.TLSSocket).servername,
            proxyAuthorization: request.headers["proxy-authorization"] ?? null,
            method: request.method,
            body: Buffer.concat(chunks).toString(),
          }),
        );
      });
    });
    await new Promise<void>((resolve) => target.listen(0, "127.0.0.1", resolve));
    targetPort = (target.address() as AddressInfo).port;
  });

  afterEach(() => {
    for (const server of servers.splice(0)) server.close();
  });

  afterAll(() => {
    tls.setDefaultCACertificates(authorities);
    target.closeAllConnections();
    target.close();
  });

  async function startProxy(reply: Reply = { tunnel: true }, secure = false): Promise<FakeProxy> {
    const heads: string[] = [];
    const open = new Set<Socket>();
    const onConnection = (socket: Socket) => {
      open.add(socket);
      socket.on("close", () => open.delete(socket));
      socket.on("error", () => socket.destroy());
      socket.once("data", (chunk: Buffer) => {
        heads.push(chunk.toString("latin1"));
        if ("reply" in reply) {
          socket.write(reply.reply);
          if (reply.end) socket.end();
          return;
        }
        const upstream = netConnect(targetPort, "127.0.0.1", () => {
          socket.write(OPEN.slice(0, 20));
          // The answer arrives in two packets.
          setTimeout(() => {
            socket.write(OPEN.slice(20));
            socket.pipe(upstream);
            upstream.pipe(socket);
          }, 5);
        });
        upstream.on("error", () => socket.destroy());
        // A socket that nothing reads any more would not notice that the client is gone.
        upstream.on("close", () => socket.resume());
        socket.on("close", () => upstream.destroy());
      });
    };
    const server: Server = secure ? tls.createServer(certificate, onConnection) : createTcpServer(onConnection);
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const pinned = await resolvePinnedProxy(
      { url: `${secure ? "https" : "http"}://proxy.test:${port}`, auth: "env:PROXY" },
      { credential: CREDENTIAL, resolver: async () => [{ address: "127.0.0.1", family: 4 }] },
    );
    return { pinned, heads, open };
  }

  const send = (proxy: FakeProxy, path: string, init?: RequestInit, address: { address: string; family: 4 | 6 } = TARGET_ADDRESS) =>
    requestPinned(new URL(path, "https://target.test"), address, init, "Web fetch", { proxy: proxy.pinned });

  async function assertAllClosed(proxy: FakeProxy): Promise<void> {
    const deadline = Date.now() + 2_000;
    while (proxy.open.size > 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(proxy.open.size, 0, "every tunnel is closed");
  }

  /** The text of an error with everything it wraps. */
  function errorText(error: unknown): string {
    return error instanceof Error ? `${error.message} ${error.stack} ${JSON.stringify(error)} ${errorText(error.cause)}` : String(error);
  }

  const proxyFailure = (message: RegExp) => (error: unknown) => {
    assert.ok(error instanceof MediaContentError, errorText(error));
    assert.equal(error.code, "proxy");
    assert.match(error.message, message);
    for (const secret of ["hunter2", CREDENTIAL, Buffer.from(CREDENTIAL).toString("base64")])
      assert.equal(errorText(error).includes(secret), false, "the credential is not in the error");
    return true;
  };

  it("a_status_that_no_response_can_carry_fails_the_request_through_a_proxy", async () => {
    const proxy = await startProxy();
    for (const status of [600, 999]) {
      await assert.rejects(send(proxy, `/status/${status}`), (error: unknown) => {
        assert.ok(error instanceof MediaContentError, errorText(error));
        assert.equal(error.code, "fetch_failed");
        assert.match(error.message, new RegExp(`^Web fetch answer has an invalid status ${status}$`));
        return true;
      });
    }
    await assertAllClosed(proxy);
  });

  it("connect_tunnel_reaches_the_pinned_target", async () => {
    const proxy = await startProxy();
    const response = await send(proxy, "/echo?x=1", { method: "POST", body: "hello", headers: { host: "evil.test" } });
    assert.equal(response.status, 200);
    // The Host header has no port for an https URL on 443, and a caller cannot replace it.
    assert.deepEqual(await response.json(), {
      host: "target.test",
      sni: "target.test",
      proxyAuthorization: null,
      method: "POST",
      body: "hello",
    });
    assert.deepEqual(proxy.heads, [
      `CONNECT 93.184.216.34:443 HTTP/1.1\r\nHost: target.test:443\r\nProxy-Authorization: Basic ${Buffer.from(CREDENTIAL).toString("base64")}\r\n\r\n`,
    ]);
    await assertAllClosed(proxy);
  });

  it("proxied_request_never_dials_the_target_directly", async () => {
    // The name does not resolve and nothing answers at the pinned address, so only the tunnel can produce this answer.
    const proxy = await startProxy();
    const started = Date.now();
    assert.equal((await send(proxy, "/")).status, 200);
    assert.equal(proxy.heads.length, 1);
    assert.ok(Date.now() - started < 5_000);
  });

  it("each_proxied_request_opens_its_own_tunnel", async () => {
    const [one, two] = [await startProxy(), await startProxy()];
    for (const proxy of [one, two, one]) await (await send(proxy, "/")).text();
    assert.deepEqual([one.heads.length, two.heads.length], [2, 1]);
    await Promise.all([assertAllClosed(one), assertAllClosed(two)]);
  });

  it("ipv6_and_ip_literal_targets_are_written_and_checked_correctly", async () => {
    const proxy = await startProxy();
    await (await send(proxy, "https://target.test:8443/", undefined, { address: "2606:4700::1111", family: 6 })).text();
    assert.match(proxy.heads[0] ?? "", /^CONNECT \[2606:4700::1111\]:8443 HTTP\/1\.1\r\nHost: target\.test:8443\r\n/);
    const literal = (await (await send(proxy, "https://93.184.216.34/")).json()) as { host: string; sni: unknown };
    assert.equal(literal.host, "93.184.216.34");
    assert.ok(!literal.sni, "an IP literal has no SNI");
  });

  it("an_https_proxy_gets_tls_on_its_own_hop", async () => {
    const proxy = await startProxy({ tunnel: true }, true);
    const response = await send(proxy, "/big");
    assert.equal((await response.arrayBuffer()).byteLength, BIG);
    await assert.rejects(
      requestPinned(new URL("https://other.test/"), TARGET_ADDRESS, undefined, "Web fetch", { proxy: proxy.pinned }),
      (error: unknown) => error instanceof Error && "code" in error && error.code === "ERR_TLS_CERT_ALTNAME_INVALID",
    );
    await assertAllClosed(proxy);
  });

  it("the_target_certificate_is_checked_against_the_original_name", async () => {
    const proxy = await startProxy();
    await assert.rejects(
      requestPinned(new URL("https://other.test/"), TARGET_ADDRESS, undefined, "Web fetch", { proxy: proxy.pinned }),
      (error: unknown) => error instanceof Error && "code" in error && error.code === "ERR_TLS_CERT_ALTNAME_INVALID",
    );
    await assertAllClosed(proxy);
  });

  it("proxy_cannot_reach_a_denied_target", async () => {
    const proxy = await startProxy();
    const url = new URL("https://intranet.test/");
    const viaProxy = async () => {
      const address = await resolvePinnedAddress(url, async () => [{ address: "10.0.0.5", family: 4 }], undefined, false, undefined);
      return requestPinned(url, address, undefined, "Web fetch", { proxy: proxy.pinned });
    };
    await assert.rejects(viaProxy(), (error: unknown) => error instanceof MediaContentError && error.code === "ssrf_denied");
    // Loopback would be the proxy machine's own, so it is refused even when the caller's policy permits loopback.
    for (const address of ["127.0.0.1", "0.0.0.0", "::1", "::ffff:127.0.0.1"]) {
      await assert.rejects(
        requestPinned(url, { address, family: address.includes(":") ? 6 : 4 }, undefined, "Web fetch", { proxy: proxy.pinned }),
        (error: unknown) => error instanceof MediaContentError && error.code === "ssrf_denied",
        address,
      );
    }
    assert.equal(proxy.heads.length + proxy.open.size, 0);
  });

  it("a_plaintext_target_is_refused", async () => {
    const proxy = await startProxy();
    await assert.rejects(
      requestPinned(new URL("http://target.test/"), TARGET_ADDRESS, undefined, "Web fetch", { proxy: proxy.pinned }),
      proxyFailure(/must use https/),
    );
    assert.equal(proxy.open.size, 0);
  });

  it("connect_failure_names_status_not_credentials", async () => {
    const authorization = `Basic ${Buffer.from(CREDENTIAL).toString("base64")}`;
    const cases: readonly (readonly [Reply, RegExp])[] = [
      [{ reply: `HTTP/1.1 407 ${CREDENTIAL}\r\nX-Echo: ${authorization}\r\n\r\n` }, /^Web fetch proxy refused CONNECT \(status 407\)$/],
      [{ reply: "HTTP/1.1 302 Found\r\nLocation: https://evil.test\r\n\r\n" }, /status 302/],
      [{ reply: `garbage ${authorization}\r\n\r\n` }, /status invalid/],
      [{ reply: `${OPEN}early bytes` }, /sent data before the tunnel/],
      [{ reply: `HTTP/1.1 200 OK\r\nX: ${"a".repeat(20_000)}` }, /too large/],
      [{ reply: "HTTP/1.1 200", end: true }, /closed the connection/],
    ];
    for (const [reply, message] of cases) {
      const proxy = await startProxy(reply);
      await assert.rejects(send(proxy, "/"), proxyFailure(message));
      await assertAllClosed(proxy);
    }
  });

  it("an_unreachable_proxy_fails_with_the_proxy_code", async () => {
    const proxy = await startProxy();
    const server = servers.pop();
    await new Promise((resolve) => server?.close(resolve));
    await assert.rejects(send(proxy, "/"), proxyFailure(/could not connect to the proxy \(ECONNREFUSED\)/));
  });

  it("a_credential_cannot_add_a_header_line", async () => {
    const proxy = await startProxy();
    const forged = { ...proxy.pinned, authorization: "Basic x\r\nX-Evil: 1" };
    await assert.rejects(
      requestPinned(new URL("https://target.test/"), TARGET_ADDRESS, undefined, "Web fetch", { proxy: forged }),
      proxyFailure(/cannot carry/),
    );
    assert.equal(proxy.open.size, 0);
  });

  it("an_abort_ends_every_phase_with_the_callers_reason", async () => {
    const cases: readonly (readonly [string, Reply, string])[] = [
      ["waiting for CONNECT", { reply: "" }, "/"],
      ["TLS handshake", { reply: OPEN }, "/"],
      ["waiting for headers", { tunnel: true }, "/hang"],
    ];
    for (const [phase, reply, path] of cases) {
      const proxy = await startProxy(reply);
      const reason = new Error(`stop: ${phase}`);
      const controller = new AbortController();
      setTimeout(() => controller.abort(reason), 60);
      await assert.rejects(send(proxy, path, { signal: controller.signal }), (error: unknown) => error === reason, phase);
      await assertAllClosed(proxy);
    }
    const proxy = await startProxy();
    const early = new Error("already stopped");
    await assert.rejects(send(proxy, "/", { signal: AbortSignal.abort(early) }), (error: unknown) => error === early);
    assert.equal(proxy.heads.length, 0);
  });

  it("an_abort_or_cancel_during_the_body_closes_the_tunnel", async () => {
    const aborted = await startProxy();
    const controller = new AbortController();
    const response = await send(aborted, "/slow-body", { signal: controller.signal });
    controller.abort(new Error("stop"));
    await response.text().catch(() => undefined);
    await assertAllClosed(aborted);

    const cancelled = await startProxy();
    await (await send(cancelled, "/big")).body?.cancel();
    await assertAllClosed(cancelled);
  });

  it("responses_without_a_body_release_the_tunnel", async () => {
    const proxy = await startProxy();
    const head = await send(proxy, "/", { method: "HEAD" });
    assert.equal(head.body, null);
    await assertAllClosed(proxy);
    assert.equal((await send(proxy, "/redirect")).status, 302);
  });

  it("a_direct_tls_request_keeps_name_host_and_certificate_checks", async () => {
    const local = { address: "127.0.0.1", family: 4 as const };
    const response = await requestPinned(new URL(`https://target.test:${targetPort}/`), local, { headers: { host: "evil.test" } });
    const seen = (await response.json()) as { host: string; sni: string };
    assert.deepEqual([seen.host, seen.sni], [`target.test:${targetPort}`, "target.test"]);
    // Same address and port as the pooled socket above, but another name: the certificate is checked again.
    await assert.rejects(
      requestPinned(new URL(`https://other.test:${targetPort}/`), local, undefined),
      (error: unknown) => error instanceof Error && "code" in error && error.code === "ERR_TLS_CERT_ALTNAME_INVALID",
    );
    await assert.rejects(pinnedFetch(new URL(`https://127.0.0.1:${targetPort}/`), undefined, { allowLoopback: true }));
  });
});
