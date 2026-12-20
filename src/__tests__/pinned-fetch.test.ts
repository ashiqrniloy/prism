import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { createServer, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { MediaContentError } from "../content.js";
import { isBlockedIp } from "../media-types.js";
import { boundResponse, pinnedFetch, requestPinned, resolvePinnedAddress } from "../pinned-fetch.js";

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
