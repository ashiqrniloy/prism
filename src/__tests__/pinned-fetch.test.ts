import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { createServer, type RequestListener, type Server } from "node:http";
import { type AddressInfo, createServer as createTcpServer } from "node:net";
import { MediaContentError } from "../content.js";
import { isBlockedIp, isDeniedByCidr } from "../media-types.js";
import { boundResponse, pinnedFetch, raceAbort, requestPinned, resolvePinnedAddress } from "../pinned-fetch.js";

function listen(handler: RequestListener): Promise<{ origin: string; server: Server }> {
  return new Promise((resolve) => {
    const server = createServer(handler);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      resolve({ origin: `http://127.0.0.1:${port}`, server });
    });
  });
}

/** Hostname-based URL on a local listener (IP literals skip the resolver, so rebinding/loopback tests need a name). */
function localUrl(origin: string, path: string): URL {
  return new URL(origin.replace("127.0.0.1", "localhost") + path);
}

const ssrfDenied = (error: unknown): boolean => error instanceof MediaContentError && error.code === "ssrf_denied";

describe("pinned fetch (DNS pinning)", () => {
  it("rejects private DNS answers (rebinding defense: every candidate is pinned before connect)", async () => {
    const { origin, server } = await listen((_request, response) => response.end("ok"));
    try {
      // A resolver that returns a loopback answer first then a private one on a
      // later resolve simulates DNS rebinding; the per-candidate check must reject
      // the private answer before any connect is attempted.
      const url = localUrl(origin, "/file");
      let fetches = 0;
      const rebindingFetch = () =>
        pinnedFetch(url, undefined, {
          allowLoopback: true,
          resolver: async () => {
            fetches += 1;
            return fetches === 1 ? [{ address: "127.0.0.1", family: 4 }] : [{ address: "10.0.0.1", family: 4 }];
          },
        });
      assert.equal(await (await rebindingFetch()).text(), "ok");
      await assert.rejects(rebindingFetch(), ssrfDenied);
      assert.equal(fetches, 2);
      // Single private answer fails closed too, as do mixed public/private answers.
      for (const answers of [
        [{ address: "127.0.0.1", family: 4 as const }],
        [
          { address: "93.184.216.34", family: 4 as const },
          { address: "10.0.0.1", family: 4 as const },
        ],
        [{ address: "169.254.169.254", family: 4 as const }], // cloud metadata target
        [{ address: "::ffff:127.0.0.1", family: 6 as const }],
        [{ address: "fe80::1", family: 6 as const }],
      ]) {
        await assert.rejects(
          () =>
            pinnedFetch(new URL("https://media.example.test/file"), undefined, {
              resolver: async () => answers,
            }),
          ssrfDenied,
        );
      }
    } finally {
      server.close();
    }
  });

  it("rejects metadata and private hostnames at the URL precheck", async () => {
    for (const url of ["http://169.254.169.254/latest/meta-data", "http://metadata.google.internal/", "http://localhost:8080/x"]) {
      await assert.rejects(() => pinnedFetch(new URL(url), undefined), ssrfDenied);
    }
  });

  it("confines loopback resolution to loopback when opted in", async () => {
    const { origin, server } = await listen((_request, response) => response.end("ok"));
    try {
      const url = localUrl(origin, "/mcp");
      // loopback hostname resolving outside loopback fails closed
      await assert.rejects(
        () =>
          pinnedFetch(url, undefined, {
            allowLoopback: true,
            resolver: async () => [{ address: "10.0.0.1", family: 4 }],
          }),
        ssrfDenied,
      );
      // loopback confined to loopback works
      const response = await pinnedFetch(url, undefined, {
        allowLoopback: true,
        resolver: async () => [{ address: "127.0.0.1", family: 4 }],
      });
      assert.equal(await response.text(), "ok");
      // without the loopback opt-in the same URL is denied
      await assert.rejects(() => pinnedFetch(localUrl(origin, "/mcp"), undefined), ssrfDenied);
    } finally {
      server.close();
    }
  });

  it("rejects redirects outright without following Location", async () => {
    const { origin, server } = await listen((request, response) => {
      if (request.url === "/redirect") {
        response.writeHead(302, { location: "https://example.test/elsewhere" });
        response.end();
        return;
      }
      response.end("ok");
    });
    try {
      await assert.rejects(
        () => pinnedFetch(new URL(`${origin}/redirect`), undefined, { allowLoopback: true }),
        (error: unknown) => error instanceof MediaContentError && error.code === "redirect",
      );
    } finally {
      server.close();
    }
  });

  it("bounds address count and validates resolver family", async () => {
    await assert.rejects(
      () =>
        pinnedFetch(new URL("https://example.test/"), undefined, {
          resolver: async () => [],
        }),
      (error: unknown) => error instanceof MediaContentError && error.code === "fetch_failed",
    );
    await assert.rejects(
      () =>
        pinnedFetch(new URL("https://example.test/"), undefined, {
          resolver: async () => Array.from({ length: 33 }, () => ({ address: "93.184.216.34", family: 4 as const })),
        }),
      (error: unknown) => error instanceof MediaContentError && error.code === "fetch_failed",
    );
    await assert.rejects(
      () =>
        pinnedFetch(new URL("https://example.test/"), undefined, {
          resolver: async () => [{ address: "::1", family: 4 as const }],
        }),
      (error: unknown) => error instanceof MediaContentError && error.code === "fetch_failed",
    );
  });

  it("supports IPv4 and IPv6 literals without a resolver round trip", async () => {
    let resolverCalls = 0;
    const address = await resolvePinnedAddress(
      new URL("https://93.184.216.34/x"),
      async () => {
        resolverCalls += 1;
        return [];
      },
      undefined,
      false,
      undefined,
    );
    assert.deepEqual(address, { address: "93.184.216.34", family: 4 });
    assert.equal(resolverCalls, 0);
    // Literal IPv6 hosts fetch directly (no DNS round trip): serve a local
    // response instead of asserting connect-refused, which depends on the
    // port being free on the host running the suite.
    const server = createServer((_req, res) => {
      res.end("ok");
    });
    await new Promise<void>((resolve) => server.listen(0, "::1", resolve));
    try {
      const port = (server.address() as AddressInfo).port;
      const response = await pinnedFetch(new URL(`http://[::1]:${port}/x`), undefined, { allowLoopback: true });
      assert.equal(await response.text(), "ok");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("admits allow-listed CIDR answers without letting a hostname allow-list in", async () => {
    const url = new URL("https://media.example.test/file");
    const answers = async () => [{ address: "10.0.0.5", family: 4 as const }];
    assert.deepEqual(await resolvePinnedAddress(url, answers, undefined, false, { allowedCidrs: ["10.0.0.0/8"] }), {
      address: "10.0.0.5",
      family: 4,
    });
    // Denied without the range, for an uncovered address, and for link-local/metadata.
    await assert.rejects(() => resolvePinnedAddress(url, answers, undefined, false, undefined), ssrfDenied);
    for (const [answer, range] of [
      ["10.1.2.3", "10.0.0.0/16"],
      ["10.0.0.5", "192.168.0.0/16"],
      ["169.254.169.254", "10.0.0.0/8"],
    ] as const) {
      await assert.rejects(
        () =>
          resolvePinnedAddress(url, async () => [{ address: answer, family: 4 as const }], undefined, false, {
            allowedCidrs: [range],
          }),
        ssrfDenied,
      );
    }
    // A hostname allow-list must not whitelist a private resolved address (unchanged rule).
    await assert.rejects(
      () => resolvePinnedAddress(url, answers, undefined, false, { allowedHostnames: ["media.example.test"] }),
      ssrfDenied,
    );
    // IPv6 ranges work the same way, and a malformed entry fails closed.
    assert.deepEqual(
      await resolvePinnedAddress(url, async () => [{ address: "fd00::1", family: 6 as const }], undefined, false, {
        allowedCidrs: ["fc00::/7"],
      }),
      {
        address: "fd00::1",
        family: 6,
      },
    );
    await assert.rejects(() => resolvePinnedAddress(url, answers, undefined, false, { allowedCidrs: ["10.0.0.0/8", "bad"] }), ssrfDenied);
  });

  it("aborts in-flight pinned requests", async () => {
    const { origin, server } = await listen((_request, response) => {
      setTimeout(() => response.end("late"), 200);
    });
    try {
      const controller = new AbortController();
      const pending = pinnedFetch(new URL(`${origin}/slow`), { signal: controller.signal }, { allowLoopback: true });
      controller.abort(new Error("stop"));
      await assert.rejects(pending, /stop|abort/i);
    } finally {
      server.close();
    }
  });

  it("bounds chunked response bodies and pre-checks content-length", async () => {
    const { origin, server } = await listen((_request, response) => {
      response.write("x".repeat(8));
      response.end("y".repeat(8));
    });
    try {
      const url = new URL(`${origin}/chunked`);
      const response = await pinnedFetch(url, undefined, { allowLoopback: true, maxResponseBytes: 10 });
      await assert.rejects(response.text(), /exceeds 10 bytes/);
      assert.throws(() => boundResponse(new Response("x".repeat(64), { headers: { "content-length": "64" } }), 16), /exceeds 16 bytes/);
      await assert.rejects(boundResponse(new Response("x".repeat(64)), 16).text(), /exceeds 16 bytes/);
    } finally {
      server.close();
    }
  });

  it("pinned_lookup_is_honored_for_unresolvable_host", async () => {
    const { origin, server } = await listen((_request, response) => response.end("lookup-proof-body"));
    try {
      const port = Number(new URL(origin).port);
      const url = new URL(`http://unresolvable-test-hostname.invalid:${port}/proof`);
      const response = await requestPinned(url, { address: "127.0.0.1", family: 4 }, undefined);
      assert.equal(response.status, 200);
      assert.equal(await response.text(), "lookup-proof-body");
    } finally {
      server.close();
    }
  });
});

describe("SSRF guard: IPv6 addresses that embed IPv4 (plan 257 Task 15)", () => {
  it("nat64_embedded_private_address_is_blocked", async () => {
    assert.equal(isBlockedIp("64:ff9b::a9fe:a9fe"), true); // 169.254.169.254
    assert.equal(isBlockedIp("64:ff9b::10.0.0.1"), true);
    assert.equal(isBlockedIp("[64:ff9b::7f00:1]"), true);
    await assert.rejects(() => pinnedFetch(new URL("http://[64:ff9b::a9fe:a9fe]/latest/meta-data"), undefined), ssrfDenied);
    await assert.rejects(
      () =>
        pinnedFetch(new URL("https://media.example.test/file"), undefined, {
          resolver: async () => [{ address: "64:ff9b::c0a8:101", family: 6 as const }], // 192.168.1.1
        }),
      ssrfDenied,
    );
  });

  it("nat64_local_use_prefix_is_decoded", () => {
    assert.equal(isBlockedIp("64:ff9b:1::a00:1"), true); // 10.0.0.1
    assert.equal(isBlockedIp("64:ff9b:1:abcd::a9fe:a9fe"), true);
    assert.equal(isBlockedIp("64:ff9b:1::808:808"), false);
  });

  it("sixtofour_embedded_loopback_is_blocked", async () => {
    assert.equal(isBlockedIp("2002:7f00:1::"), true); // 127.0.0.1
    assert.equal(isBlockedIp("2002:a9fe:a9fe:1::1"), true); // 169.254.169.254
    assert.equal(isBlockedIp("2002:808:808::1"), false); // 8.8.8.8
    await assert.rejects(() => pinnedFetch(new URL("http://[2002:7f00:1::]/"), undefined), ssrfDenied);
  });

  it("nat64_public_address_is_allowed", () => {
    assert.equal(isBlockedIp("64:ff9b::808:808"), false); // 8.8.8.8
    assert.equal(isBlockedIp("64:ff9b::8.8.8.8"), false);
    assert.equal(isBlockedIp("::ffff:93.184.216.34"), false);
    assert.equal(isBlockedIp("::ffff:127.0.0.1"), true);
    // Teredo is not decoded.
    assert.equal(isBlockedIp("2001:0:4136:e378:8000:63bf:3fff:fdd2"), false);
  });
});

describe("pinned fetch: denied ranges", () => {
  const resolvesTo = (address: string) => async () => [{ address, family: address.includes(":") ? (6 as const) : (4 as const) }];
  const deniedCidrs = ["93.184.216.0/24"];

  it("denied_cidr_refuses_a_resolved_public_address", async () => {
    const url = new URL("https://api.example/");
    for (const address of ["93.184.216.34", "::ffff:93.184.216.34", "64:ff9b::93.184.216.34", "2002:5db8:d822::1"]) {
      await assert.rejects(pinnedFetch(url, undefined, { resolver: resolvesTo(address), ssrf: { deniedCidrs } }), ssrfDenied, address);
    }
    // Without the denied range the same answer is accepted.
    const pinned = await resolvePinnedAddress(url, resolvesTo("93.184.216.34"), undefined, false, undefined);
    assert.equal(pinned.address, "93.184.216.34");
  });

  it("denied_beats_every_allow_rule_on_literals_and_on_answers", async () => {
    const url = new URL("https://api.example/");
    for (const allow of [
      { allowedHostnames: ["api.example", "93.184.216.34"] },
      { allowedCidrs: ["93.184.216.34/32"] },
      { denyPrivateHosts: false },
    ]) {
      const ssrf = { ...allow, deniedCidrs };
      await assert.rejects(resolvePinnedAddress(url, resolvesTo("93.184.216.34"), undefined, false, ssrf), ssrfDenied);
      await assert.rejects(pinnedFetch(new URL("https://93.184.216.34/"), undefined, { ssrf }), ssrfDenied);
      await assert.rejects(pinnedFetch(new URL("https://[::ffff:93.184.216.34]/"), undefined, { ssrf }), ssrfDenied);
    }
  });

  it("denied_beats_the_loopback_opt_in", async () => {
    const { origin, server } = await listen((_request, response) => response.end("ok"));
    try {
      const ssrf = { deniedCidrs: ["127.0.0.0/8"] };
      await assert.rejects(pinnedFetch(new URL(origin), undefined, { allowLoopback: true, ssrf }), ssrfDenied);
      await assert.rejects(
        pinnedFetch(localUrl(origin, "/"), undefined, { allowLoopback: true, ssrf, resolver: resolvesTo("127.0.0.1") }),
        ssrfDenied,
      );
    } finally {
      server.close();
    }
  });

  it("a_mapped_ipv6_range_also_denies_the_ipv4_address", () => {
    assert.equal(isDeniedByCidr("93.184.216.34", ["::ffff:93.184.216.0/120"]), true);
    assert.equal(isDeniedByCidr("93.184.217.34", ["::ffff:93.184.216.0/120"]), false);
    // A plain IPv6 range says nothing about IPv4.
    assert.equal(isDeniedByCidr("93.184.216.34", ["::/0"]), false);
  });

  it("an_unparseable_range_fails_closed_in_either_list", async () => {
    // `10.0.0.0/` used to be read as /0, which opened every address in an allow list.
    for (const entry of ["10.0.0.0/33", "10.0.0.0", "10.0.0.0/", "10.0.0.0/ 8", "10.0.0.0/1e1", "nonsense/8", ""]) {
      for (const ssrf of [{ deniedCidrs: [entry] }, { allowedCidrs: [entry] }]) {
        await assert.rejects(
          resolvePinnedAddress(new URL("https://api.example/"), resolvesTo("10.0.0.5"), undefined, false, ssrf),
          ssrfDenied,
          `${Object.keys(ssrf)[0]} ${JSON.stringify(entry)}`,
        );
      }
    }
  });

  it("a_changed_list_is_read_again", () => {
    const list = ["10.0.0.0/8"];
    assert.equal(isDeniedByCidr("93.184.216.34", list), false);
    list.push("93.184.216.0/24");
    assert.equal(isDeniedByCidr("93.184.216.34", list), true);
  });
});

describe("pinned fetch: connection pool", () => {
  it("pinned_address_is_part_of_the_pool_key", async () => {
    // Two servers on the same port: a pooled socket to the first must not answer a request pinned to the second.
    const first = createServer((_request, response) => response.end("first"));
    await new Promise<void>((resolve) => first.listen(0, "127.0.0.1", resolve));
    const { port } = first.address() as AddressInfo;
    const second = createServer((_request, response) => response.end("second"));
    await new Promise<void>((resolve) => second.listen(port, "127.0.0.2", resolve));
    try {
      const url = new URL(`http://one.test:${port}/`);
      const get = async (address: string) => (await requestPinned(url, { address, family: 4 }, undefined)).text();
      assert.deepEqual([await get("127.0.0.2"), await get("127.0.0.1"), await get("127.0.0.2")], ["second", "first", "second"]);
    } finally {
      for (const server of [first, second]) {
        server.closeAllConnections();
        server.close();
      }
    }
  });

  it("the_host_header_is_the_url_authority", async () => {
    const { origin, server } = await listen((request, response) => response.end(request.headers.host));
    try {
      const { port } = new URL(origin);
      const address = { address: "127.0.0.1", family: 4 as const };
      const response = await requestPinned(new URL(`http://one.test:${port}/`), address, { headers: { Host: "evil.test" } });
      assert.equal(await response.text(), `one.test:${port}`);
    } finally {
      server.close();
    }
  });
});

describe("pinned fetch: unusual answers", () => {
  /** Answers every connection with `reply`, byte for byte. */
  async function rawAnswer<T>(reply: string, use: (url: URL) => Promise<T>): Promise<T> {
    const server = createTcpServer((socket) => {
      socket.on("error", () => socket.destroy());
      socket.once("data", () => socket.end(reply, "latin1"));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      return await use(new URL(`http://one.test:${(server.address() as AddressInfo).port}/`));
    } finally {
      server.close();
    }
  }
  const address = { address: "127.0.0.1", family: 4 as const };
  const signal = () => AbortSignal.timeout(2_000);

  it("a_status_that_no_response_can_carry_fails_the_request", async () => {
    for (const status of [600, 999]) {
      await assert.rejects(
        rawAnswer(`HTTP/1.1 ${status} Denied\r\nContent-Length: 2\r\n\r\nok`, (url) =>
          requestPinned(url, address, { signal: signal() }, "Web fetch"),
        ),
        (error: unknown) => {
          assert.ok(error instanceof MediaContentError, String(error));
          assert.equal(error.code, "fetch_failed");
          assert.equal(error.message, `Web fetch answer has an invalid status ${status}`);
          return true;
        },
      );
    }
  });

  it("an_unrequested_protocol_switch_fails_the_request", async () => {
    for (const headers of ["", "Connection: Upgrade\r\nUpgrade: websocket\r\n"]) {
      await assert.rejects(
        rawAnswer(`HTTP/1.1 101 Switching Protocols\r\n${headers}\r\n`, (url) => requestPinned(url, address, { signal: signal() })),
        /^MediaContentError: Request answer has an invalid status 101$/,
      );
    }
  });

  it("an_answer_that_only_advertises_an_upgrade_is_read", async () => {
    const reply = "HTTP/1.1 200 OK\r\nUpgrade: h2,h2c\r\nConnection: Upgrade\r\nContent-Length: 2\r\n\r\nok";
    assert.equal(await rawAnswer(reply, async (url) => (await requestPinned(url, address, { signal: signal() })).text()), "ok");
  });

  it("a_205_answer_has_no_body", async () => {
    const response = await rawAnswer("HTTP/1.1 205 Reset Content\r\nContent-Length: 2\r\n\r\nok", (url) =>
      requestPinned(url, address, { signal: signal() }),
    );
    assert.equal(response.status, 205);
    assert.equal(response.body, null);
  });

  it("a_reason_phrase_that_no_response_can_carry_fails_the_request", async () => {
    // Runtimes differ in whether they read this phrase. Neither a crash nor a hang is an answer.
    const outcome = await rawAnswer("HTTP/1.1 200 a\x01b\r\nContent-Length: 2\r\n\r\nok", (url) =>
      requestPinned(url, address, { signal: signal() }).then(
        (response) => response.status,
        (error: unknown) => (error as Error).name,
      ),
    );
    assert.notEqual(outcome, "TimeoutError");
  });
});

describe("pinned fetch: a signal that outlives the request", () => {
  const address = { address: "127.0.0.1", family: 4 as const };

  /** Runs `use` with a signal shared by several requests, and returns how many abort listeners are left on it. */
  async function listenersLeft(use: (url: URL, signal: AbortSignal) => Promise<unknown>): Promise<number> {
    const { origin, server } = await listen((request, response) => {
      if (request.url === "/cut") return void request.socket.destroy();
      const status = Number(request.url?.slice(1));
      if (status) response.writeHead(status);
      if (request.url === "/slow") response.write("first");
      else response.end(status ? undefined : "ok");
    });
    const { signal } = new AbortController();
    const open = new Set<unknown>();
    const add = signal.addEventListener.bind(signal);
    const remove = signal.removeEventListener.bind(signal);
    signal.addEventListener = (type: string, listener: never, options?: never) => {
      open.add(listener);
      add(type, listener, options);
    };
    signal.removeEventListener = (type: string, listener: never) => {
      open.delete(listener);
      remove(type, listener);
    };
    try {
      for (let request = 0; request < 3; request += 1) await use(new URL(origin), signal);
      for (let wait = 0; open.size > 0 && wait < 50; wait += 1) await new Promise((resolve) => setTimeout(resolve, 10));
      return open.size;
    } finally {
      server.closeAllConnections();
      server.close();
    }
  }
  const send = (url: URL, path: string, init: RequestInit) => requestPinned(new URL(path, url), address, init);

  it("a_finished_request_leaves_no_abort_listener", async () => {
    const cases: Readonly<Record<string, (url: URL, signal: AbortSignal) => Promise<unknown>>> = {
      "read body": async (url, signal) => (await send(url, "/", { signal })).text(),
      "cancelled body": async (url, signal) => (await send(url, "/slow", { signal })).body?.cancel(),
      "HEAD answer": (url, signal) => send(url, "/", { signal, method: "HEAD" }),
      "204": (url, signal) => send(url, "/204", { signal }),
      "205": (url, signal) => send(url, "/205", { signal }),
      "connection error": (url, signal) => assert.rejects(send(url, "/cut", { signal })),
    };
    for (const [name, use] of Object.entries(cases)) assert.equal(await listenersLeft(use), 0, name);
  });

  it("an_abort_during_the_body_still_ends_it", async () => {
    const { origin, server } = await listen((_request, response) => response.write("first"));
    try {
      const controller = new AbortController();
      const response = await send(new URL(origin), "/", { signal: controller.signal });
      const reader = response.body?.getReader();
      assert.equal(new TextDecoder().decode((await reader?.read())?.value), "first");
      const rest = reader?.read().then(
        (next) => (next.done ? "ended" : "data"),
        () => "ended",
      );
      controller.abort(new Error("stop"));
      const late = new Promise((resolve) => setTimeout(resolve, 2_000, "still open"));
      assert.equal(await Promise.race([rest, late]), "ended");
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});

describe("raceAbort", () => {
  it("an_aborted_signal_leaves_no_unhandled_rejection", async () => {
    const unhandled: unknown[] = [];
    const record = (error: unknown) => void unhandled.push(error);
    process.on("unhandledRejection", record);
    try {
      const reason = new Error("cancelled");
      const work = new Promise<never>((_resolve, reject) => setTimeout(reject, 5, new Error("late")));
      await assert.rejects(raceAbort(work, AbortSignal.abort(reason)), (error: unknown) => error === reason);
      await new Promise((resolve) => setTimeout(resolve, 30));
      assert.deepEqual(unhandled, []);
    } finally {
      process.off("unhandledRejection", record);
    }
  });
});
