import { expect, test } from "bun:test";
import { principalKeyOf } from "../principal.js";

test("principalKeyOf is length-prefixed so kinds and ids cannot collide", () => {
  expect(principalKeyOf({ kind: "user", id: "alice" })).toBe("4:user:alice");
  expect(principalKeyOf({ kind: "a:b", id: "c" })).not.toBe(principalKeyOf({ kind: "a", id: "b:c" }));
  expect(principalKeyOf(undefined)).toBe("");
});
