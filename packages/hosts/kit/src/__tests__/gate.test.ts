import { expect, test } from "bun:test";
import { hostOriginGate } from "../gate.js";

const req = (headers: Record<string, string>) => new Request("http://local/", { headers });

test("exact lists: case-insensitive, port included, missing Host refused, missing Origin allowed", () => {
  const gate = hostOriginGate({ allowedHosts: ["LOCALHOST:123"], allowedOrigins: ["HTTPS://GOOD.TEST"] });
  for (const [host, origin, refusal] of [
    ["localhost:123", undefined, undefined],
    ["localhost:123", "https://good.test", undefined],
    [undefined, undefined, "forbidden_host"],
    ["localhost", undefined, "forbidden_host"],
    ["localhost:123.evil", undefined, "forbidden_host"],
    ["localhost:123", "null", "forbidden_origin"],
    ["localhost:123", "https://good.test.evil", "forbidden_origin"],
  ] as const) {
    expect(gate(req({ ...(host ? { host } : {}), ...(origin ? { origin } : {}) }))).toBe(refusal);
  }
});

test("empty_allowed_hosts_denies", () => {
  const gate = hostOriginGate({ allowedHosts: [] });
  expect(gate(req({ host: "evil.example" }))).toBe("forbidden_host");
  expect(gate(req({ host: "127.0.0.1:1" }))).toBe("forbidden_host");
  expect(gate(req({}))).toBe("forbidden_host");
});

test("empty_allowed_origins_denies, with or without an Origin header", () => {
  const gate = hostOriginGate({ allowedOrigins: [] });
  expect(gate(req({ host: "a", origin: "http://a" }))).toBe("forbidden_origin");
  expect(gate(req({ host: "a" }))).toBe("forbidden_origin");
});

test("loopback { port } default is the exact loopback names on that port", () => {
  const gate = hostOriginGate({ loopback: { port: 8080 } });
  expect(gate(req({ host: "127.0.0.1:8080" }))).toBeUndefined();
  expect(gate(req({ host: "[::1]:8080", origin: "http://localhost:8080" }))).toBeUndefined();
  expect(gate(req({ host: "localhost:9090" }))).toBe("forbidden_host");
  expect(gate(req({ host: "localhost:8080", origin: "http://evil.example" }))).toBe("forbidden_origin");
  // An explicit list replaces the default.
  expect(hostOriginGate({ loopback: { port: 8080 }, allowedHosts: ["agent.example"] })(req({ host: "agent.example" }))).toBeUndefined();
});

test("loopback any-port accepts any port on a loopback name, refuses DNS-rebound and unparsable hosts", () => {
  const gate = hostOriginGate({ loopback: "any-port" });
  expect(gate(req({ host: "localhost:4242" }))).toBeUndefined();
  expect(gate(req({ host: "127.0.0.1" }))).toBeUndefined();
  expect(gate(req({ host: "evil.example:4242" }))).toBe("forbidden_host");
  expect(gate(req({ host: "user@localhost" }))).toBe("forbidden_host");
  expect(gate(req({ host: "local host" }))).toBe("forbidden_host");
  expect(gate(req({}))).toBe("forbidden_host");
  // any-port is a Host default only: Origin is checked by an explicit list.
  expect(gate(req({ host: "localhost:1", origin: "https://evil.example" }))).toBeUndefined();
  const listed = hostOriginGate({ loopback: "any-port", allowedOrigins: ["http://localhost:3000"] });
  expect(listed(req({ host: "localhost:1", origin: "http://localhost:3000" }))).toBeUndefined();
  expect(listed(req({ host: "localhost:1", origin: "https://evil.example" }))).toBe("forbidden_origin");
});

test("no list and no loopback default checks nothing; requireOrigin refuses a missing Origin", () => {
  expect(hostOriginGate()(req({}))).toBeUndefined();
  const browser = hostOriginGate({ allowedOrigins: ["https://app.test"], requireOrigin: true });
  expect(browser(req({}))).toBe("forbidden_origin");
  expect(browser(req({ origin: "https://app.test" }))).toBeUndefined();
});

test("hostFromUrl checks the URL host of a request without a Host header", () => {
  const gate = hostOriginGate({ loopback: "any-port", hostFromUrl: true });
  expect(gate(new Request("http://localhost:9/mcp"))).toBeUndefined();
  expect(gate(new Request("http://evil.example/mcp"))).toBe("forbidden_host");
  // A Host header wins over the URL.
  expect(gate(new Request("http://localhost/mcp", { headers: { host: "evil.example" } }))).toBe("forbidden_host");
});
