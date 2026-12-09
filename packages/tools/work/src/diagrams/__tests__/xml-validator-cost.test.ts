import { test } from "bun:test";
import { ok, throws } from "node:assert";
import { DiagramsCapError, DiagramsXmlMalformedError, validateDrawioXml } from "../index.js";

// GHSA-7cfw-w2rf-f3jc: fast-xml-parser <=5.12.0 rescans a whitespace run before a stray `=` in an
// attribute section, so XMLValidator.validate is quadratic in the run length (200 KB took ~45 s).
// validateDrawioXml runs on model-supplied diagram XML, so the cost at the byte cap must stay linear.
const CAP_BYTES = 4 * 1024 * 1024;
const BOUND_MS = 3_000;

function strayEqualsAttributeRun(totalBytes: number): string {
  // `<a` + whitespace run + `=>`, the advisory's shape, padded to exactly totalBytes.
  return `<a ${" ".repeat(totalBytes - 5)}=>`;
}

test("drawio_validation_is_bounded_at_the_byte_cap", () => {
  const xml = strayEqualsAttributeRun(CAP_BYTES);
  ok(Buffer.byteLength(xml) === CAP_BYTES);
  const start = performance.now();
  throws(() => validateDrawioXml(xml, { caps: { maxBytes: CAP_BYTES } }), DiagramsXmlMalformedError);
  const elapsed = performance.now() - start;
  // 5.12.1 validates this in ~150 ms; 5.11.1 would take hours at this size.
  ok(elapsed < BOUND_MS, `validation took ${elapsed.toFixed(0)} ms at the ${CAP_BYTES}-byte cap (bound ${BOUND_MS} ms)`);
});

test("drawio_byte_cap_rejects_before_validation", () => {
  const xml = strayEqualsAttributeRun(CAP_BYTES + 1);
  throws(() => validateDrawioXml(xml, { caps: { maxBytes: CAP_BYTES } }), DiagramsCapError);
});
