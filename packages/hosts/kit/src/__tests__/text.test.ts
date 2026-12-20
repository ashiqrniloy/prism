import { expect, test } from "bun:test";
import { clipUtf8 } from "../index.js";

test("clip_utf8_cuts_at_a_byte_limit_without_splitting_a_code_point", () => {
  expect(clipUtf8("😀😀", 5)).toBe("😀");
  expect(clipUtf8("😀😀", 3)).toBe("");
  expect(clipUtf8("aé😀", 3)).toBe("aé");
  expect(clipUtf8("abc", 3)).toBe("abc");
  expect(clipUtf8("abcd", 0)).toBe("");
  const long = "é".repeat(10_000);
  expect(Buffer.byteLength(clipUtf8(long, 1001))).toBe(1000);
  expect(() => clipUtf8("a", -1)).toThrow(RangeError);
  expect(() => clipUtf8("a", 1.5)).toThrow(RangeError);
});
