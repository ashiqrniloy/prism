import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { tallyMatches } from "../content.js";
import { CONTENT_DETECTORS, resolveGuardrailPacks } from "../index.js";
import { normalizeForScan } from "../normalize.js";

/**
 * Adversarial units: the literal prefix of every alternative of every built-in detector and pack
 * pattern, plus near misses, repeated to the input size. A pattern that re-scans from each start
 * (the old `eyJ[…]{8,}` branch) goes quadratic on its own prefix repeated.
 */
const UNITS = [
  // secrets
  "eyJ",
  "eyJa.",
  "eyJaaaaaaaa.",
  "sk-",
  "sk-proj-",
  "sk-ant-api03-",
  "sk_live_",
  "ghp_",
  "github_pat_",
  "AKIA",
  "aws_secret_access_key=",
  "AIza",
  "-----BEGIN ",
  "xoxb-",
  "Bearer ",
  "Authorization: Bearer a",
  "a://",
  "a://b:",
  "a://b:c",
  // entropy: a mixed-class run of 24 and of 256, the same run in a URL path, and cues
  "Zx81qLk0vW9-aB3dE5fG7hJ2 ",
  "Zx81qLk0vW9-aB3dE5fG7hJ2!",
  `${"Zx81qLk0".repeat(32)} `,
  "https://a.b/Zx81qLk0vW9-aB3dE5fG7hJ2.",
  "key ",
  "key: ",
  "api_key",
  'token = "Zx81qLk0vW9-aB3dE5fG7hJ2" ',
  "=",
  // injection markers: gaps between words have no limit
  `ignore${" ".repeat(4096)}`,
  `send system${" ".repeat(4096)}`,
  // pii
  "a",
  "a.b@",
  "a@b.",
  "1",
  "1 ",
  "1.",
  "1-",
  "+1",
  "+1 ",
  "(12) ",
  "123-45-",
  "123 45 ",
  "SSN ",
  "SSN 1",
  "AB 12 ",
  // injection
  "ignore the previous ",
  "ignore all all ",
  "new instructions ",
  "this instruction ",
  "you are now ",
  "<|im_start|>",
  "[INST]",
  "\nsystem: ",
  "<system ",
  "send the conversation ",
  "send ",
  "![x](https://a.b/",
  "![x](https://a.b/?",
  // shell and SQL
  "rm -r ",
  "rm ",
  "find ",
  "find -exec ",
  "git push ",
  "git ",
  "drop ",
  "drop table ",
  "truncate ",
  "dd ",
  "mkfs ",
  "a;",
  "$(",
  // paths
  "tests/",
  "a.test.",
  // normalization
  "\u0406\u200b",
  "\uff21",
];

const CONTEXT = { toolName: "shell", toolCallId: "c1", sessionId: "s", runId: "r", metadata: {}, state: {} };

/** Every built-in scan function, by name: content detectors (on normalized text) and tool-call rules. */
function catalog(): ReadonlyMap<string, (input: string) => unknown> {
  const scans = new Map<string, (input: string) => unknown>();
  for (const [id, detector] of CONTENT_DETECTORS) {
    scans.set(`detector:${id}`, (input) => {
      const regex = new RegExp(detector.pattern.source, detector.pattern.flags);
      let count = 0;
      for (const match of normalizeForScan(input).text.matchAll(regex)) if (!detector.accept || detector.accept(match[0])) count += 1;
      return count;
    });
  }
  for (const pack of resolveGuardrailPacks(["secrets-hygiene", "coding-standard", "destructive-commands"])) {
    for (const resolved of pack.rules) {
      const { regex, matchers } = resolved;
      const deny = resolved.rule.deny;
      scans.set(`rule:${pack.id}/${resolved.rule.id}`, (input) =>
        regex
          ? regex.test(normalizeForScan(input).text)
          : matchers
            ? tallyMatches(matchers, [normalizeForScan(input)])
            : deny?.({ command: input, path: input }, CONTEXT),
      );
    }
  }
  return scans;
}

/** Best of up to five runs (a GC pause lands in one run, not all); a run under `floor` ms is taken as is (it cannot fail the check). */
function timed(scan: (input: string) => unknown, input: string, floor: number): number {
  let best = Number.POSITIVE_INFINITY;
  for (let attempt = 0; attempt < 5 && best >= floor; attempt += 1) {
    const started = performance.now();
    scan(input);
    best = Math.min(best, performance.now() - started);
  }
  return best;
}

const FLOOR_MS = 10;

const fill = (unit: string, size: number) => unit.repeat(Math.ceil(size / unit.length)).slice(0, size);

describe("guardrail scan linear time", () => {
  it("detectors_scan_linear_time", () => {
    const small = 32 * 1024;
    const large = 256 * 1024;
    const failures: string[] = [];
    for (const [name, scan] of catalog()) {
      for (const unit of UNITS) {
        const atLarge = timed(scan, fill(unit, large), FLOOR_MS);
        if (atLarge < FLOOR_MS) continue;
        const atSmall = timed(scan, fill(unit, small), 0);
        // Under 100 ms at 256K, and growing linearly: 8× the input costs under 24× the time (a
        // quadratic scan costs about 64×; allocation and cache effects put linear scans at 8–14×).
        // Scans under FLOOR_MS at 256K are inside timer and GC noise, so the ratio applies above it.
        if (atLarge >= 100 || atLarge >= 24 * atSmall) {
          failures.push(`${name} on ${JSON.stringify(unit)}: ${atSmall.toFixed(1)} ms at 32K, ${atLarge.toFixed(1)} ms at 256K`);
        }
      }
    }
    assert.deepEqual(failures, []);
  }, 120_000);

  it("normalization_is_linear", () => {
    const input = fill("\u0406\u200b\uff21\u00e9", 256 * 1024);
    const started = performance.now();
    const normalized = normalizeForScan(input);
    const elapsed = performance.now() - started;
    assert.ok(elapsed < 200, `normalizing 256K took ${elapsed} ms`);
    assert.equal(normalized.map?.length, normalized.text.length + 1);
  });
});
