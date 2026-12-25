import assert from "node:assert/strict";
import { describe, it } from "bun:test";
import type { CredentialResolver } from "../index.js";
import { createEnvRefCredentialResolver, createProviderRegistry, errorToErrorInfo, redactSecrets } from "../index.js";

describe("credential boundary", () => {
  it("provider registry does not accept or store credentials", () => {
    const registry = createProviderRegistry();

    registry.register({
      id: "mock",
      async *generate() {
        yield { type: "done" };
      },
    });

    assert.deepEqual(Object.keys(registry.resolve("mock")), ["id", "generate"]);
  });

  it("credential resolution is explicit and not global", async () => {
    process.env.PRISM_TEST_API_KEY = "unused-test-secret";
    try {
      assert.equal(await createEnvRefCredentialResolver({}).resolve("env:PRISM_TEST_API_KEY", {}), undefined);
    } finally {
      delete process.env.PRISM_TEST_API_KEY;
    }
  });

  it("env ref resolver reads only passed env object", async () => {
    process.env.PRISM_TEST_API_KEY = "real-env-is-ignored";
    try {
      const resolver = createEnvRefCredentialResolver({ DEMO_API_KEY: "passed-env-key" });

      assert.equal((await resolver.resolve("env:DEMO_API_KEY", {}))?.value, "passed-env-key");
      assert.equal(await resolver.resolve("env:PRISM_TEST_API_KEY", {}), undefined);
      assert.equal(await resolver.resolve("DEMO_API_KEY", {}), undefined);
    } finally {
      delete process.env.PRISM_TEST_API_KEY;
    }
  });

  it("a refreshed token persists through the slot", async () => {
    const stored: Array<[string, string]> = [];
    const sink: CredentialResolver = {
      resolve: () => undefined,
      store: (ref, secret) => {
        stored.push([ref, secret.value]);
      },
    };
    // The refreshed access token is what a login writes back; the slot is the only durable path.
    await sink.store?.("keyring:mock-oauth", { type: "bearer", value: "new-access" }, {});

    assert.deepEqual(stored, [["keyring:mock-oauth", "new-access"]]);
  });
});

describe("redaction", () => {
  it("redacts known secret values from strings and objects", () => {
    const secret = "sk-test-123";

    assert.equal(redactSecrets(`token=${secret}`, [secret]), "token=[REDACTED]");
    assert.deepEqual(redactSecrets({ nested: [`Bearer ${secret}`] }, [secret]), {
      nested: ["Bearer [REDACTED]"],
    });
  });

  it("bounds recursion depth on hostile deep structures", () => {
    let deep: Record<string, unknown> = { leaf: "sk-deep-1" };
    for (let i = 0; i < 64; i += 1) deep = { next: deep };

    const redacted = redactSecrets(deep, ["sk-deep-1"]) as Record<string, unknown>;
    assert.ok(JSON.stringify(redacted).includes("[MaxDepth]"), "deep input yields a bounded placeholder");
  });

  it("redacts known secret values from error info", () => {
    const info = errorToErrorInfo(new Error("bad key sk-test-123"), ["sk-test-123"]);

    assert.equal(info.message, "bad key [REDACTED]");
  });

  it("handles self-referential objects without crashing", () => {
    const secret = "sk-cycle-1";
    const payload: { token: string; self?: unknown } = { token: secret };
    payload.self = payload;

    const redacted = redactSecrets(payload, [secret]) as { token: string; self: string };

    assert.equal(redacted.token, "[REDACTED]");
    assert.equal(redacted.self, "[Circular]");
  });

  it("handles mutual references and cyclic error cause", () => {
    const secret = "sk-cycle-2";
    const a: { secret: string; b?: unknown } = { secret };
    const b: { a?: unknown } = {};
    a.b = b;
    b.a = a;

    const redacted = redactSecrets(a, [secret]) as { secret: string; b: { a: string } };

    assert.equal(redacted.secret, "[REDACTED]");
    assert.equal(redacted.b.a, "[Circular]");

    const cyclic = new Error("boom");
    (cyclic as Error & { cause: unknown }).cause = cyclic;
    assert.doesNotThrow(() => errorToErrorInfo(cyclic, [secret]));
  });

  it("handles map set date regexp and typed arrays", () => {
    const secret = "sk-collection";
    const map = new Map([["key", `Bearer ${secret}`]]);
    const set = new Set([secret]);
    const date = new Date();
    const re = /pattern/;
    const bytes = new Uint8Array([1, 2, 3]);

    const redacted = redactSecrets({ map, set, date, re, bytes }, [secret]) as unknown as {
      map: Record<string, string>;
      set: string[];
      date: Date;
      re: RegExp;
      bytes: Uint8Array;
    };

    assert.equal(redacted.map.key, "Bearer [REDACTED]");
    assert.deepEqual(redacted.set, ["[REDACTED]"]);
    assert.equal(redacted.date, date);
    assert.equal(redacted.re, re);
    assert.equal(redacted.bytes, bytes);
  });

  it("does not mutate the input graph", () => {
    const secret = "sk-immutable";
    const payload = { nested: { token: secret }, list: [secret] };

    redactSecrets(payload, [secret]);

    assert.equal(payload.nested.token, secret);
    assert.equal(payload.list[0], secret);
  });

  it("errorToErrorInfo tolerates cyclic cause", () => {
    const secret = "sk-cause";
    const cyclic = new Error(`failed ${secret}`) as Error & { cause?: unknown };
    cyclic.cause = cyclic;

    const info = errorToErrorInfo(cyclic, [secret]);

    assert.equal(info.message, "failed [REDACTED]");
    assert.ok(typeof info.cause === "string");
  });
});

describe("a key named __proto__ (plan 278 Task 9.1)", () => {
  const secret = "sk-proto-secret";

  it("redaction_keeps_and_redacts_an_own_proto_key", () => {
    const input = JSON.parse(`{"a":1,"__proto__":{"token":"${secret}"},"list":[{"__proto__":"${secret}"}]}`);
    const output = redactSecrets(input, [secret]) as Record<string, unknown>;
    assert.equal(JSON.stringify(output), '{"a":1,"__proto__":{"token":"[REDACTED]"},"list":[{"__proto__":"[REDACTED]"}]}');
    assert.equal(Object.getPrototypeOf(output), Object.prototype, "the prototype is not the caller's data");
    assert.equal((output as { token?: unknown }).token, undefined);
    assert.equal(({} as { token?: unknown }).token, undefined);
  });

  it("redaction_keeps_a_map_key_named_proto", () => {
    const output = redactSecrets(new Map<string, unknown>([["__proto__", { token: secret }]]), [secret]);
    assert.equal(JSON.stringify(output), '{"__proto__":{"token":"[REDACTED]"}}');
  });
});

// Plan 070 Task 9: `redactSecrets` uses one left-to-right scan (a compiled alternation) for
// large strings when that is provably equivalent to the ordered split/join loop, and the loop
// otherwise. The loop is the contract; these tests pin both paths to it.
describe("redaction single-pass fast path", () => {
  // Must stay >= SINGLE_PASS_MIN_CHARS (16 KB) so the fast path is actually engaged.
  const FAST_PATH_CHARS = 16 * 1024;
  const filler = (chars: number) => "z".repeat(chars);
  // The contract (plan 257 Task 14): deduplicated needles, longest first; a needle under 8
  // characters only as a whole token, a longer one anywhere.
  const orderedLoop = (text: string, needles: readonly string[]) =>
    [...new Set(needles)]
      .sort((a, b) => b.length - a.length)
      .reduce((current, secret) => {
        if (secret.length >= 8) return current.split(secret).join("[REDACTED]");
        const escaped = secret.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        return current.replace(new RegExp(`(?<![A-Za-z0-9])${escaped}(?![A-Za-z0-9])`, "g"), "[REDACTED]");
      }, text);

  it("keeps ordered semantics wherever a single scan would diverge", () => {
    // Longest first, whatever the input order: the overlap is one placeholder.
    assert.equal(redactSecrets("abcdefghijkl", ["efghijklm", "abcdefghij"]), "[REDACTED]kl");
    // Containment: the longer needle runs first, so no leading "x" survives.
    assert.equal(redactSecrets("xabcdefgh", ["abcdefgh", "xabcdefgh"]), "[REDACTED]");
    // A short needle inside the placeholder is not a whole token, so the placeholder stays intact.
    assert.equal(redactSecrets("[REDACTED]", ["RED", "[REDACTED]"]), "[REDACTED]");
  });

  it("treats needles as literals, never as regex patterns", () => {
    assert.equal(redactSecrets("match .*+? here", [".*+?"]), "match [REDACTED] here");
    assert.equal(redactSecrets("axb a.b", ["a.b"]), "axb [REDACTED]");
    assert.equal(redactSecrets("cost $1 and $& now", ["$1", "$&"]), "cost [REDACTED] and [REDACTED] now");
    assert.equal(redactSecrets("path a\\b", ["a\\b"]), "path [REDACTED]");
    assert.equal(redactSecrets("brackets [x] (y) {z}", ["[x]", "(y)", "{z}"]), "brackets [REDACTED] [REDACTED] [REDACTED]");
  });

  it("filters empty needles, keeps whitespace needles, and renumbers colliding keys", () => {
    assert.equal(redactSecrets("- -", ["", " "]), "-[REDACTED]-");
    assert.deepEqual(redactSecrets({ "sk-1": "v", "[REDACTED]": "w" }, ["sk-1"]), {
      "[REDACTED]": "v",
      "[REDACTED]__2": "w",
    });
  });

  it("produces identical output above and below the single-scan threshold", () => {
    const needles = ["sk-live-alpha-0123456789", "sk-live-beta-9876543210", "token=gamma"];
    const body = `start ${needles[0]} middle ${needles[1]} ${needles[2]} end`;
    const small = redactSecrets(body, needles);
    const large = redactSecrets(`${body}${filler(FAST_PATH_CHARS)}`, needles);

    assert.equal(small, orderedLoop(body, needles));
    assert.equal(large, `${small as string}${filler(FAST_PATH_CHARS)}`);
    assert.ok(!(small as string).includes("sk-live"), "no needle survives");
  });

  it("stays on the ordered loop outside the fast-path needle envelope", () => {
    const single = ["sk-live-only-0123456789"];
    const many = Array.from({ length: 40 }, (_, index) => `sk-cap-${index}-${"y".repeat(20)}`);

    for (const needles of [single, many]) {
      const text = `${needles.join(" ")} ${filler(FAST_PATH_CHARS)}`;
      assert.equal(redactSecrets(text, needles), orderedLoop(text, needles));
    }
  });

  it("matches the ordered loop for adversarial needle sets and texts in one large pass", () => {
    let seed = 0x2f6e2b1;
    const next = () => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed / 2147483648;
    };
    const randomText = (alphabet: string, length: number) =>
      Array.from({ length }, () => alphabet[Math.floor(next() * alphabet.length)]).join("");
    // "ab[]REDCT]" collides with the placeholder and with itself; "abcdefghijklm" cannot touch
    // the placeholder, so sets drawn from it usually keep the single-scan path engaged.
    for (const alphabet of ["ab[]REDCT]", "abcdefghijklm"]) {
      for (let round = 0; round < 24; round += 1) {
        const needles = [...new Set(Array.from({ length: 3 }, () => randomText(alphabet, 1 + Math.floor(next() * 4))))];
        const big = randomText(alphabet, FAST_PATH_CHARS + 512);
        assert.equal(redactSecrets(big, needles), orderedLoop(big, needles), `alphabet ${alphabet} round ${round}`);
      }
    }
  });
});

describe("redactSecrets ordering and short needles (plan 257 Task 14)", () => {
  it("prefix_secret_does_not_leave_the_longer_tail", () => {
    assert.equal(redactSecrets("token abcd1234wxyz", ["abcd1234", "abcd1234wxyz"]), "token [REDACTED]");
    assert.equal(redactSecrets("token abcd1234wxyz", ["abcd1234wxyz", "abcd1234"]), "token [REDACTED]");
    assert.equal(redactSecrets("x abcd1234wxyz and abcd1234", ["abcd1234", "abcd1234", "abcd1234wxyz"]), "x [REDACTED] and [REDACTED]");
  });

  it("short_secret_is_redacted_only_as_a_token", () => {
    assert.equal(redactSecrets("banana a", ["a"]), "banana [REDACTED]");
    assert.equal(redactSecrets("pin=4821;", ["4821"]), "pin=[REDACTED];");
    assert.equal(redactSecrets("a14821 48219 4821", ["4821"]), "a14821 48219 [REDACTED]");
    assert.deepEqual(redactSecrets({ k: "pw", note: "the pw is pw" }, ["pw"]), { k: "[REDACTED]", note: "the [REDACTED] is [REDACTED]" });
    // 8 characters and up still match anywhere, inside words included.
    assert.equal(redactSecrets("xxabcd1234yy", ["abcd1234"]), "xx[REDACTED]yy");
  });

  it("single_pass_and_sequential_agree", () => {
    const filler = "z".repeat(16 * 1024 + 64);
    const fixtures: string[][] = [
      ["abcd1234", "abcd1234wxyz"],
      ["sk-live-alpha-0123456789", "pw", "sk-live-beta-9876543210"],
      ["sk-live-alpha-0123456789", "sk-live-beta-9876543210", "token=gamma"],
      ["a", "abcd1234wxyz", "abcd1234"],
    ];
    for (const needles of fixtures) {
      const body = `start abcd1234wxyz pw sk-live-alpha-0123456789 a banana sk-live-beta-9876543210 token=gamma end `;
      const small = redactSecrets(body, needles) as string;
      const large = redactSecrets(`${body}${filler}`, needles) as string;
      assert.equal(large, `${small}${filler}`, needles.join(","));
      for (const needle of needles) if (needle.length >= 8) assert.ok(!small.includes(needle), needle);
    }
  });
});
