import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { nextTick } from "../cron.js";

const start = Date.UTC(2027, 0, 1); // a Friday
const next = (expression: string, timezone?: string) => {
  const tick = nextTick("s", expression, timezone, start);
  return tick === undefined ? undefined : new Date(tick).toISOString();
};

describe("nextTick", () => {
  it("cron_parser_table", () => {
    const table: readonly (readonly [expression: string, expected: string, timezone?: string])[] = [
      ["* * * * *", "2027-01-01T00:01:00.000Z"],
      ["0 2 * * *", "2027-01-01T02:00:00.000Z"],
      ["  0   2 * *  * ", "2027-01-01T02:00:00.000Z"],
      ["15,45 * * * *", "2027-01-01T00:15:00.000Z"],
      ["0 9-17 * * *", "2027-01-01T09:00:00.000Z"],
      ["*/20 5 * * *", "2027-01-01T05:00:00.000Z"],
      ["10-50/20 * * * *", "2027-01-01T00:10:00.000Z"],
      ["0 0 15 3 *", "2027-03-15T00:00:00.000Z"],
      ["0 0 * * 1", "2027-01-04T00:00:00.000Z"],
      ["0 0 * * mon-fri", "2027-01-04T00:00:00.000Z"],
      ["0 9 * * *", "2027-01-01T14:00:00.000Z", "America/New_York"],
    ];
    for (const [expression, expected, timezone] of table) assert.equal(next(expression, timezone), expected, expression);
  });

  it("the_zone_is_utc_unless_the_schedule_names_one", () => {
    const before = process.env.TZ;
    process.env.TZ = "Asia/Tokyo";
    try {
      assert.equal(next("0 2 * * *"), "2027-01-01T02:00:00.000Z");
    } finally {
      if (before === undefined) delete process.env.TZ;
      else process.env.TZ = before;
    }
  });

  it("an_invalid_expression_or_zone_names_the_schedule", () => {
    for (const expression of [
      "",
      "@daily",
      "* * * *",
      "0 * * * * *",
      "60 * * * *",
      "0 24 * * *",
      "*/0 * * * *",
      "5-1 * * * *",
      "x * * * *",
    ]) {
      assert.throws(() => next(expression), /^Error: schedule "s": /, expression);
    }
    assert.throws(() => next("0 2 * * *", "Mars/Base"), /schedule "s": .*Mars\/Base/);
  });

  it("an_impossible_date_has_no_tick", () => {
    assert.equal(next("0 0 31 2 *"), undefined);
  });
});
