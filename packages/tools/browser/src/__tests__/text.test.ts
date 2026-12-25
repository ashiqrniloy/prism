/**
 * Plan 267 Task 4: the browser's marked UTF-8 cut runs on the kernel's `clipUtf8`, so it never splits a
 * character. The former Buffer cut could end in U+FFFD and overrun `maxBytes` by up to 2 bytes.
 */

import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { clipWithMarker } from "../text.js";

describe("browser clipWithMarker", () => {
  it("browser_clip_never_splits_a_character_and_appends_the_marker_only_when_cut", () => {
    // "é" is 2 bytes: a 3-byte budget keeps one and drops the second whole.
    assert.equal(clipWithMarker("éé", 3), "é…");
    // "😀" is 4 bytes: 5 bytes keep "a😀"; 4 bytes keep "a" and drop the emoji whole, never half of it.
    assert.equal(clipWithMarker("a😀b", 5), "a😀…");
    assert.equal(clipWithMarker("a😀b", 4), "a…");
    for (const text of ["éé", "a😀b", "日本語テキスト"]) {
      for (let max = 0; max <= Buffer.byteLength(text); max += 1) {
        const clipped = clipWithMarker(text, max, "");
        assert.ok(Buffer.byteLength(clipped) <= max, `${text} at ${max}`);
        assert.ok(!clipped.includes("\uFFFD"), `${text} at ${max}`);
      }
    }
    assert.equal(clipWithMarker("short", 10), "short");
    assert.equal(clipWithMarker("abcdef", 3, " [cut]"), "abc [cut]");
  });
});
