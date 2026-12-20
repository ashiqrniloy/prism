import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import {
  assertSupportedRetentionPolicy,
  DEFAULT_MAX_STORE_PAGE_SIZE,
  decodeRetentionCursor,
  encodeRetentionCursor,
  PersistenceLifecycleError,
  storePageLimit,
} from "../index.js";

describe("storePageLimit", () => {
  it("default_limit_is_100", () => {
    assert.equal(storePageLimit(undefined), 100);
    assert.equal(storePageLimit(), 100);
    assert.equal(storePageLimit(undefined, 1000), 100);
    assert.equal(storePageLimit(undefined, 50), 50);
  });

  it("negative_limit_is_refused", () => {
    for (const bad of [-2, -1, 0, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      assert.throws(() => storePageLimit(bad), {
        name: "RangeError",
        message: `limit must be an integer from 1 to ${DEFAULT_MAX_STORE_PAGE_SIZE}`,
      });
    }
  });

  it("oversized_limit_is_refused", () => {
    for (const bad of [DEFAULT_MAX_STORE_PAGE_SIZE + 1, 1e9, Number.MAX_SAFE_INTEGER + 1]) {
      assert.throws(() => storePageLimit(bad), {
        name: "RangeError",
        message: `limit must be an integer from 1 to ${DEFAULT_MAX_STORE_PAGE_SIZE}`,
      });
    }
    assert.equal(storePageLimit(DEFAULT_MAX_STORE_PAGE_SIZE), DEFAULT_MAX_STORE_PAGE_SIZE);
    assert.equal(storePageLimit(1), 1);
  });

  it("limit_is_bounded_by_host_max_page_size", () => {
    assert.equal(storePageLimit(50, 50), 50);
    assert.throws(() => storePageLimit(51, 50), {
      name: "RangeError",
      message: "limit must be an integer from 1 to 50",
    });
    assert.equal(storePageLimit(750, 1000), 750);
    assert.throws(() => storePageLimit(1001, 1000), {
      name: "RangeError",
      message: "limit must be an integer from 1 to 1000",
    });
  });

  it("rejects an invalid host maxPageSize", () => {
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER]) {
      assert.throws(() => storePageLimit(1, bad), {
        name: "RangeError",
        message: "maxPageSize must be a positive safe integer",
      });
    }
  });
});

describe("retention cursor and policy validation", () => {
  it("round-trips a retention keyset cursor and rejects malformed tokens", () => {
    const token = encodeRetentionCursor("2026-01-01T00:00:00.000Z", "sess-1");
    assert.deepEqual(decodeRetentionCursor(token), {
      updatedAt: "2026-01-01T00:00:00.000Z",
      id: "sess-1",
    });

    for (const bad of [
      "",
      "not-valid!!!",
      Buffer.from("{}", "utf8").toString("base64url"),
      Buffer.from(JSON.stringify({ updatedAt: "", id: "s1" }), "utf8").toString("base64url"),
      Buffer.from(JSON.stringify({ updatedAt: "2026-01-01T00:00:00.000Z", id: "s1", extra: 1 }), "utf8").toString("base64url"),
      "a".repeat(4097),
    ]) {
      assert.throws(
        () => decodeRetentionCursor(bad),
        (error: unknown) => error instanceof PersistenceLifecycleError && error.code === "ERR_PRISM_PERSISTENCE_LIFECYCLE",
      );
    }
  });

  it("refuses unenforced RetentionPolicy fields and invalid maxAgeDays", () => {
    const base = { id: "p", createdAt: "2026-01-01T00:00:00.000Z", maxAgeDays: 90 };
    assert.doesNotThrow(() => assertSupportedRetentionPolicy(base));
    assert.doesNotThrow(() => assertSupportedRetentionPolicy({ id: "p", createdAt: "2026-01-01T00:00:00.000Z" }));

    for (const [field, extra] of [
      ["maxEntriesPerSession", { maxEntriesPerSession: 0 }],
      ["maxTotalBytes", { maxTotalBytes: 0 }],
      ["archiveStore", { archiveStore: "" }],
      ["appliedKinds", { appliedKinds: [] }],
    ] as const) {
      assert.throws(
        () => assertSupportedRetentionPolicy({ ...base, ...extra }),
        (error: unknown) =>
          error instanceof PersistenceLifecycleError &&
          error.code === "ERR_PRISM_LIFECYCLE_POLICY_UNSUPPORTED" &&
          error.message.includes(field),
      );
    }

    for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.throws(
        () => assertSupportedRetentionPolicy({ ...base, maxAgeDays: bad }),
        (error: unknown) => error instanceof PersistenceLifecycleError && error.code === "ERR_PRISM_LIFECYCLE_LIMITS",
      );
    }
  });
});
