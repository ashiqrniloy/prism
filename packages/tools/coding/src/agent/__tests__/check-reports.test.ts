import { afterEach, beforeEach, test } from "bun:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSecretRedactor, type ToolExecutionContext, type ToolResult } from "@arnilo/prism";
import { type CheckReport, type CheckReportDefinition, junitReportsAvailable } from "../check-reports/index.js";
import { parseJestJson } from "../check-reports/jest-json.js";
import { loadXmlParser, parseJunit } from "../check-reports/junit.js";
import { parseTap } from "../check-reports/tap.js";
import { createCodingCheckTool, type NamedCheckDefinition } from "../checks.js";

let dir: string;
let cwd: string;
beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "prism-check-report-")));
  cwd = join(dir, "ws");
  await mkdir(cwd);
});
afterEach(() => rm(dir, { recursive: true, force: true }));

const ctx = (signal?: AbortSignal): ToolExecutionContext => ({
  sessionId: "s",
  runId: "r",
  toolCallId: "tc-1",
  metadata: {},
  ...(signal !== undefined ? { signal } : {}),
});
const textOf = (result: ToolResult): string => result.content?.map((block) => (block.type === "text" ? block.text : "")).join("") ?? "";
const reportOf = (result: ToolResult): CheckReport => {
  const report = result.metadata?.report as CheckReport | undefined;
  assert.ok(report, `no report: ${JSON.stringify(result.metadata)} ${textOf(result)}`);
  return report;
};

/** A check that runs `script` under `sh`. */
const sh = (script: string, report?: CheckReportDefinition, extra: Partial<NamedCheckDefinition> = {}): NamedCheckDefinition => ({
  file: "/bin/sh",
  args: ["-c", script],
  ...(report !== undefined ? { report } : {}),
  ...extra,
});
const run = (def: NamedCheckDefinition, signal?: AbortSignal, root = cwd) =>
  createCodingCheckTool(root, { checks: { unit: def } }).execute({ name: "unit" }, ctx(signal));

/** Run a check whose report file is `content`. */
async function runFile(format: "junit" | "jest-json", content: string): Promise<ToolResult> {
  await writeFile(join(cwd, "source"), content);
  return run(sh("cp source out; echo raw output; exit 1", { format, path: "out" }));
}
const junit = async (xml: string) => {
  const parser = await loadXmlParser();
  assert.ok(parser);
  return parseJunit(xml, parser);
};

test("junit_report_yields_failures_with_file_and_line: a real bun test report", async () => {
  await writeFile(
    join(cwd, "a.test.ts"),
    `import { describe, expect, test } from "bun:test";
describe("math <suite>", () => {
  test("adds & \\"q\\"", () => { expect(1 + 1).toBe(3); });
  test("ok", () => {});
  test.skip("later", () => {});
  describe("inner", () => { test("throws", () => { throw new Error("boom\\nline2"); }); });
});`,
  );
  const result = await run({
    file: process.execPath,
    args: ["test", "--reporter=junit", "--reporter-outfile=.junit.xml", "./a.test.ts"],
    report: { format: "junit", path: ".junit.xml" },
  });
  const report = reportOf(result);
  assert.deepEqual([report.total, report.passed, report.failed, report.skipped], [4, 1, 2, 1]);
  const [adds, throws] = report.failures;
  assert.deepEqual({ ...adds, message: "" }, { suite: "math <suite>", test: 'adds & "q"', file: "a.test.ts", line: 3, message: "" });
  assert.match(adds?.message ?? "", /^expect\(received\)\.toBe\(expected\)\n\nExpected: 3\nReceived: 2$/);
  assert.deepEqual(throws, { suite: "math <suite> > inner", test: "throws", file: "a.test.ts", line: 6, message: "boom\nline2" });
  const text = textOf(result);
  assert.ok(
    text.startsWith(
      '2 failed, 1 passed, 1 skipped\na.test.ts:3 math <suite> › adds & "q": expect(received).toBe(expected)\na.test.ts:6 math <suite> > inner › throws: boom\n\n',
    ),
    text,
  );
  assert.match(text, /\[check exited with code 1\]$/);
  assert.equal(result.metadata?.exitCode, 1);
});

test("junit reads pytest, jest-junit, bare-root, CDATA, attribute-only and repeated failures", async () => {
  const pytest =
    await junit(`<?xml version="1.0" encoding="utf-8"?><testsuites><testsuite name="pytest" errors="1" failures="1" skipped="1" tests="4">
<testcase classname="tests.test_x.TestC" name="test_007" time="0.1"><failure message="assert 1 == 2">def test():
&gt;   assert 1 == 2</failure></testcase>
<testcase classname="" name="tests.broken"><error message="collection failure">ImportError</error></testcase>
<testcase classname="tests.test_x" name="007"/>
<testcase classname="tests.test_x" name="s"><skipped type="pytest.skip" message="no">why</skipped></testcase></testsuite></testsuites>`);
  assert.deepEqual([pytest.passed, pytest.failed, pytest.skipped], [1, 2, 1]);
  assert.deepEqual(pytest.failures, [
    { suite: "tests.test_x.TestC", test: "test_007", message: "assert 1 == 2" },
    { suite: "pytest", test: "tests.broken", message: "collection failure" },
  ]);

  const jest =
    await junit(`<testsuites name="jest tests"><testsuite name="math" tests="1"><testcase classname="math adds" name="math adds" time="0">
<failure>Error: expect(received) &amp;amp; more
    at x.js:1:2</failure></testcase></testsuite></testsuites>`);
  assert.deepEqual(jest.failures, [{ suite: "math", test: "math adds", message: "Error: expect(received) &amp; more\n    at x.js:1:2" }]);

  const bare =
    await junit(`<testsuite name="S" file="s.rb"><testcase name="42"><failure message="one" line="12"/><failure><![CDATA[two &lt; <b>]]></failure></testcase>
<testcase name="attr"><failure message="only&#10;attr &#x41;&bogus;&#0;"/></testcase><error message="teardown"/></testsuite>`);
  assert.deepEqual(bare.failures, [
    { suite: "S", test: "42", file: "s.rb", line: 12, message: "one\ntwo &lt; <b>" },
    { suite: "S", test: "attr", file: "s.rb", message: "only\nattr A&bogus;&#0;" },
    { test: "S", file: "s.rb", message: "teardown" },
  ]);
});

test("junit_entity_expansion_is_off", async () => {
  const entities = Array.from({ length: 9 }, (_, i) => `<!ENTITY lol${i + 1} "${`&lol${i};`.repeat(10)}">`).join("\n");
  const xml = `<?xml version="1.0"?>\n<!DOCTYPE lolz [\n<!ENTITY lol0 "lol">\n${entities}\n]>
<testsuites><testsuite name="s"><testcase name="t &lol9;"><failure message="&lol9;"/></testcase></testsuite></testsuites>`;
  const report = reportOf(await runFile("junit", xml));
  assert.deepEqual(report.failures, [{ suite: "s", test: "t &lol9;", message: "&lol9;" }]);

  const external = await runFile("junit", '<!DOCTYPE l [<!ENTITY ext SYSTEM "file:///etc/passwd">]>\n<testsuite name="&ext;"/>');
  assert.equal(external.metadata?.reportError, "report_invalid");
});

const NODE_TAP = `TAP version 13
# Subtest: suite
    # Subtest: bad \\# hash
    not ok 1 - bad \\# hash
      ---
      duration_ms: 4.808356
      type: 'test'
      location: '/repo/b.test.mjs:2:27'
      failureType: 'testCodeFailure'
      error: |-
        first line

          second: line
      code: 'ERR_ASSERTION'
      stack: |-
        TestContext.<anonymous> (file:///repo/b.test.mjs:2:57)
      ...
    # Subtest: ok
    ok 2 - ok
      ---
      duration_ms: 7.389757
      ...
    # Subtest: sk
    ok 3 - sk # SKIP
    # Subtest: todo bad
    not ok 4 - todo bad # TODO later
      ---
      error: 'x'
      ...
    1..4
not ok 1 - suite
  ---
  type: 'suite'
  location: '/repo/b.test.mjs:2:1'
  error: '1 subtest failed'
  ...
# Subtest: hook
    # Subtest: inner
    ok 1 - inner
    1..1
not ok 2 - hook
  ---
  location: '/repo/b.test.mjs:9:1'
  error: 'after hook ''failed'''
  ...
not ok 3 - top fail
  ---
  location: '/repo/b.test.mjs:4:1'
  error: 'single'
  ...
1..3
# tests 8
`;

test("tap_stdout_yields_failures: node --test output counts leaves once", async () => {
  await writeFile(join(cwd, "out.tap"), NODE_TAP);
  const result = await run(sh("cat out.tap; echo 'not ok 9 - on stderr' >&2; exit 1", { format: "tap" }));
  const report = reportOf(result);
  assert.deepEqual([report.total, report.passed, report.failed, report.skipped], [7, 2, 3, 2]);
  assert.deepEqual(report.failures, [
    { suite: "suite", test: "bad # hash", file: "/repo/b.test.mjs", line: 2, message: "first line\n\n  second: line" },
    { test: "hook", file: "/repo/b.test.mjs", line: 9, message: "after hook 'failed'" },
    { test: "top fail", file: "/repo/b.test.mjs", line: 4, message: "single" },
  ]);
  assert.match(textOf(result), /^3 failed, 2 passed, 2 skipped\n\/repo\/b\.test\.mjs:2 suite › bad # hash: first line\n/);
});

// `bun run` puts a `node` that is Bun itself first on PATH.
const node =
  (process.env.PATH ?? "")
    .split(":")
    .filter((dir) => dir !== "" && !dir.includes("bun-node"))
    .map((dir) => join(dir, "node"))
    .find((file) => existsSync(file)) ?? "";
test.skipIf(node === "")("tap reads a live node --test run", async () => {
  await writeFile(
    join(cwd, "b.test.mjs"),
    `import { describe, it } from "${"node:" + "test"}";
describe("outer", () => {
  describe("inner", () => { it("fails", () => { throw new Error("boom\\nmore"); }); });
  it("passes", () => {});
});`,
  );
  const report = reportOf(await run({ file: node, args: ["--test", "--test-reporter=tap", "b.test.mjs"], report: { format: "tap" } }));
  assert.deepEqual([report.total, report.passed, report.failed, report.skipped], [2, 1, 1, 0]);
  assert.deepEqual(report.failures, [{ suite: "outer > inner", test: "fails", file: "b.test.mjs", line: 3, message: "boom\nmore" }]);
});

test("tap reads Vitest blocks, node-tap maps, bail out and unnumbered points", () => {
  const vitest = parseTap(
    `TAP version 13
1..1
not ok 1 - a.test.ts # time=3.00ms {
    1..2
    ok 1 - fine # time=1.00ms
    not ok 2 - bad # time=1.00ms
        ---
        error:
            name: "AssertionError"
            message: "expected 1\\nto be 2"
        at: "/repo/a.test.ts:5:13"
        actual: "1"
        ...
}
`,
    100,
  );
  assert.deepEqual(vitest, {
    passed: 1,
    failed: 1,
    skipped: 0,
    failures: [{ suite: "a.test.ts", test: "bad", file: "/repo/a.test.ts", line: 5, message: "expected 1\nto be 2" }],
  });
  const other = parseTap(
    `ok
not ok plain #5 name
not ok 3 - mapped
  ---
  message: "m"
  at:
    line: 7
    column: 3
    file: test/x.js
  ...
okay this is not a point
Bail out! no database
ok 4 - never read
`,
    100,
  );
  assert.deepEqual(other, {
    passed: 1,
    failed: 3,
    skipped: 0,
    failures: [
      { test: "plain #5 name", message: "" },
      { test: "mapped", file: "test/x.js", line: 7, message: "m" },
      { test: "Bail out!", message: "no database" },
    ],
  });
  assert.equal(parseTap("no results here\n", 100), undefined);
});

test("tap stdout is bounded and the cut is flagged", async () => {
  const result = await run(sh("echo 'not ok 1 - first'; yes 'ok 2 - filler' | head -c 9000000", { format: "tap" }));
  const report = reportOf(result);
  assert.equal(report.truncated, true);
  assert.equal(report.failed, 1);
  assert.ok(report.passed > 500_000 && report.passed < 9_000_000 / 14, String(report.passed));
  assert.match(textOf(result), /^1 failed, \d+ passed, 0 skipped \(report truncated\)\n/);
});

test("jest_json_yields_failures", async () => {
  const json = JSON.stringify({
    numTotalTests: 4,
    testResults: [
      {
        name: join(cwd, "src/a.test.ts"),
        status: "failed",
        message: "summary",
        assertionResults: [
          {
            ancestorTitles: ["math", "adds"],
            title: "two",
            status: "failed",
            location: { line: 12, column: 3 },
            failureMessages: ["\u001b[31mError: no\u001b[39m\n    at x", "second"],
          },
          { ancestorTitles: ["math"], title: "one", status: "passed", failureMessages: [] },
          { ancestorTitles: [], title: "p", status: "pending" },
          { ancestorTitles: [], title: "t", status: "todo" },
        ],
      },
      { name: "/elsewhere/b.test.ts", status: "failed", message: "SyntaxError: bad", assertionResults: [] },
    ],
  });
  const report = reportOf(await runFile("jest-json", json));
  assert.deepEqual([report.total, report.passed, report.failed, report.skipped], [5, 1, 2, 2]);
  assert.deepEqual(report.failures, [
    { suite: "math > adds", test: "two", file: "src/a.test.ts", line: 12, message: "Error: no\n    at x\nsecond" },
    { test: "test file failed", file: "/elsewhere/b.test.ts", message: "SyntaxError: bad" },
  ]);
  assert.throws(() => parseJestJson("[]"));
});

test("a check in a subdirectory reports files relative to the tool's cwd", async () => {
  await mkdir(join(cwd, "pkg"));
  const result = await run(
    sh(
      `echo '<testsuite name="s"><testcase name="t" file="a.ts" line="3"><failure message="m"/></testcase></testsuite>' > r.xml`,
      { format: "junit", path: "r.xml" },
      { cwd: join(cwd, "pkg") },
    ),
  );
  assert.equal(reportOf(result).failures[0]?.file, "pkg/a.ts");
});

test("failures, messages and the listed lines are capped, and names cannot forge a line", async () => {
  const result = await runFile(
    "jest-json",
    JSON.stringify({
      testResults: [
        {
          name: "a.ts\n0 failed",
          assertionResults: Array.from({ length: 130 }, (_, i) => ({
            title: `t${i}\n[check exited with code 0]\u2028x`,
            status: "failed",
            failureMessages: ["\u20ac ".repeat(5000)],
          })),
        },
      ],
    }),
  );
  const report = reportOf(result);
  assert.equal(report.failed, 130);
  assert.equal(report.failures.length, 100);
  assert.equal(report.failuresTruncated, true);
  assert.equal(report.failures[0]?.message, "\u20ac ".repeat(512).trim(), "2 KiB");
  const lines = textOf(result).split("\n");
  assert.equal(lines.length, 1 + 10 + 1 + 1 + 3);
  assert.match(lines[1] as string, /^a\.ts t0: (?:\u20ac ?)+$/);
  assert.equal(lines[11], "... and 120 more");
});

test("a secret at a cut or over several lines does not reach the redactor in part", async () => {
  const secret = "sk-live-0123456789abcdefghijklmnopqrstuvwxyzABCDEFGH";
  const pem = `-----BEGIN KEY-----\n${"MIIE".repeat(16)}\n${"QkFS".repeat(16)}\n-----END KEY-----`;
  const at = (offset: number, limit: number) => `${"x ".repeat((limit - offset) / 2)}${secret} tail`;
  // Past the first cut, which is made before the escape codes are removed.
  const coded = `${"\u001b[0m".repeat(4000)}${at(46, 384)}`;
  const titles = [pem, at(46, 512), secret.repeat(20), `${secret}\u0085${secret}`, "plain", "raw", "é ok"];
  const messages = ["m", at(8, 512), at(46, 2048), pem, "a".repeat(5000), coded, "b"];
  const result = await runFile(
    "jest-json",
    JSON.stringify({
      testResults: [{ assertionResults: titles.map((title, i) => ({ title, status: "failed", failureMessages: [messages[i]] })) }],
    }),
  );
  const redact = createSecretRedactor([secret, pem]);
  const shown = JSON.stringify([redact.redact(textOf(result)), redact.redact(result.metadata)]);
  assert.doesNotMatch(shown, /sk-live|MIIE|QkFS/);
  const { failures } = reportOf(result);
  assert.deepEqual(
    failures.map(({ test }) => test),
    ["-----BEGIN KEY-----", "x ".repeat(233).trim(), "[cut]", secret, "plain", "raw", "é ok"],
  );
  assert.deepEqual([failures[3]?.message, failures[4]?.message, failures[5]?.message], [pem, "[cut]", "x ".repeat(169).trim()]);
});

test("stale_report_is_deleted_before_the_run", async () => {
  await writeFile(join(cwd, "out"), '{"testResults":[]}');
  const result = await run(sh("ls; exit 1", { format: "jest-json", path: "out" }));
  assert.equal(result.metadata?.reportError, "report_missing");
  assert.equal(result.metadata?.report, undefined);
  assert.equal(existsSync(join(cwd, "out")), false);
});

test("missing_report_keeps_the_raw_result_and_names_the_error", async () => {
  const script = "echo some output; echo more >&2; exit 3";
  const before = await run(sh(script));
  assert.deepEqual(before, {
    toolCallId: "tc-1",
    name: "coding_check",
    content: [{ type: "text", text: "some output\nmore\n\n[check exited with code 3]" }],
    metadata: { name: "unit", exitCode: 3, summary: "failed (3)" },
  });
  for (const report of [{ format: "junit", path: "none.xml" }, { format: "tap" }] as const) {
    const result = await run(sh(script, report));
    assert.deepEqual(result, { ...before, metadata: { ...before.metadata, reportError: "report_missing" } });
  }
});

test("a malformed, unfinished, oversized or non-regular report is report_invalid", async () => {
  for (const [format, content] of [
    ["junit", "<testsuites><testsuite><testcase name='a'/>"],
    ["junit", "<html></html>"],
    ["junit", ""],
    ["jest-json", '{"testResults":['],
  ] as const) {
    assert.equal((await runFile(format, content)).metadata?.reportError, "report_invalid", content);
  }
  const report = { format: "jest-json", path: "out" } as const;
  for (const script of ["rm -f out; mkdir out", "rm -rf out; mkfifo out", "rm -f out; head -c 8388609 /dev/zero > out"]) {
    await rm(join(cwd, "out"), { recursive: true, force: true });
    assert.equal((await run(sh(script, report))).metadata?.reportError, "report_invalid", script);
  }
});

test("a junit report over 2 MiB is not parsed and the text says why; other formats keep 8 MiB", async () => {
  const bytes = 2 * 1024 * 1024;
  const xml = (size: number) => `<testsuite>${" ".repeat(size - 23)}</testsuite>`;
  assert.ok(reportOf(await runFile("junit", xml(bytes))));
  const over = await runFile("junit", xml(bytes + 1024));
  assert.deepEqual(over.metadata, { name: "unit", exitCode: 1, summary: "failed (1)", reportError: "report_invalid" });
  assert.match(textOf(over), /^raw output\n\n?\[check report not read: it is over the 2\.0MB limit\]\n\[check exited with code 1\]$/);
  assert.ok(reportOf(await runFile("jest-json", `{"testResults":[]${" ".repeat(bytes * 3)}}`)));
});

test("a missing cwd is named, a missing executable keeps its own error", async () => {
  const missing = await run(sh("true", undefined, { cwd: "pkg" }));
  assert.equal(missing.error?.message, `check unit cwd does not exist: ${join(cwd, "pkg")}`);
  const executable = await run({ file: join(cwd, "none"), args: [] });
  assert.match(executable.error?.message ?? "", /ENOENT.*none/);
});

test("a report that could not be deleted is not read", async () => {
  await mkdir(join(cwd, "out"));
  // The directory cannot be unlinked, so the file that replaces it is not trusted either.
  const result = await run(sh(`rmdir out; echo '{"testResults":[]}' > out`, { format: "jest-json", path: "out" }));
  assert.equal(result.metadata?.reportError, "report_invalid");
});

test("report links planted in the workspace never delete or read outside it", async () => {
  const outside = join(dir, "outside");
  await mkdir(outside);
  const secret = join(outside, "r.json");
  await writeFile(secret, '{"testResults":[]}');

  // The file itself is a link: the link goes, its target stays.
  await symlink(secret, join(cwd, "r.json"));
  const relinked = await run(sh(`test -e r.json && exit 9; ln -s ${secret} r.json`, { format: "jest-json", path: "r.json" }));
  assert.equal(relinked.metadata?.exitCode, 0);
  assert.equal(relinked.metadata?.reportError, "report_invalid");

  // A directory on the way is a link.
  await symlink(outside, join(cwd, "reports"));
  const through = await run(sh("true", { format: "jest-json", path: "reports/r.json" }));
  assert.equal(through.metadata?.reportError, "report_invalid");

  // The link appears during the run, after the delete found nothing.
  const during = await run(sh(`ln -s ${outside} planted`, { format: "jest-json", path: "planted/r.json" }));
  assert.equal(during.metadata?.exitCode, 0);
  assert.equal(during.metadata?.reportError, "report_invalid");
  assert.equal(await readFile(secret, "utf8"), '{"testResults":[]}');
});

test("report_path_outside_cwd_fails_the_load", () => {
  const load = (report: unknown) => () => createCodingCheckTool(cwd, { checks: { unit: sh("true", report as CheckReportDefinition) } });
  for (const path of ["../out.xml", "a/../../out.xml", "/tmp/out.xml", join(cwd, "out.xml"), ".", "a/.."]) {
    assert.throws(load({ format: "junit", path }), /report\.path must be a relative path inside the check's cwd/, path);
  }
  assert.throws(load({ format: "junit" }), /report\.path is required for junit/);
  assert.throws(load({ format: "jest-json", path: "" }), /report\.path is required for jest-json/);
  assert.throws(load({ format: "tap", path: "out.tap" }), /report\.path is not used by tap/);
  assert.throws(load({ format: "yaml", path: "x" }), /report\.format must be one of/);
  assert.doesNotThrow(load({ format: "junit", path: "..reports/out.xml" }));
});

test("runs that share a report file take turns", async () => {
  // Without turns the second run deletes or replaces the first one's report before it is read.
  const def = (name: string) =>
    sh(
      `test -e busy && exit 9; touch busy; sleep 0.2; echo '<testsuite><testcase name="${name}"><failure/></testcase></testsuite>' > r.xml; rm busy`,
      {
        format: "junit",
        path: "r.xml",
      },
    );
  const results = await Promise.all(["one", "two", "three"].map((name) => run(def(name))));
  assert.deepEqual(
    results.map((result) => [result.metadata?.exitCode, reportOf(result).failures[0]?.test]),
    [
      [0, "one"],
      [0, "two"],
      [0, "three"],
    ],
  );
});

test("a timed-out or aborted check has no report", async () => {
  const timed = await run(sh("echo 'not ok 1 - x'; sleep 30", { format: "tap" }, { timeoutMs: 300 }));
  assert.equal(timed.metadata?.timedOut, true);
  assert.equal(timed.metadata?.report, undefined);
  assert.doesNotMatch(textOf(timed), /failed,/);

  await writeFile(join(cwd, "r.xml"), "<testsuite/>");
  const controller = new AbortController();
  const pending = run(sh("sleep 30", { format: "junit", path: "r.xml" }), controller.signal);
  setTimeout(() => controller.abort(), 200);
  assert.equal((await pending).error?.message, "Operation aborted");
});

test("large hostile reports parse in bounded time", async () => {
  const started = performance.now();
  const size = 2 * 1024 * 1024;
  parseTap(`${" ".repeat(size)}x\nnot ok ${"# ".repeat(size / 2)}\n`, 100);
  parseTap(
    Array.from({ length: 2000 }, (_, i) => `${" ".repeat(i)}not ok ${"n".repeat(50)}`)
      .reverse()
      .join("\n"),
    100,
  );
  parseTap("not ok 1\n  ---\n".repeat(size / 16), 100);
  await junit(
    `<testsuite>${'<testcase name="t"><failure message="&amp;&#38;&"/></testcase>'.replace('&"', '"').repeat(30_000)}</testsuite>`,
  );
  await assert.rejects(junit("<testsuite>".repeat(100_000)));
  assert.ok(performance.now() - started < 60_000, `${performance.now() - started} ms`);
});

test("a junit check without the optional XML peer is report_unavailable", async () => {
  assert.equal(await junitReportsAvailable(), true);
  // The module mock would leak into this process's other tests, so the missing peer runs in its own.
  // Bun rejects only the first import of a throwing mock, so the child makes one import.
  const file = join(cwd, "missing.test.ts");
  await writeFile(
    file,
    `import { expect, mock, test } from "bun:test";
mock.module("fast-xml-parser", () => { throw new Error("Cannot find package"); });
const { readCheckReport } = await import(${JSON.stringify(join(import.meta.dirname, "../check-reports/index.ts"))});
test("missing", async () => {
  await Bun.write(${JSON.stringify(join(cwd, "r.xml"))}, "<testsuite/>");
  const source = { cwd: ${JSON.stringify(cwd)}, checkCwd: ${JSON.stringify(cwd)}, stdout: "", stdoutTruncated: false };
  expect(await readCheckReport({ format: "junit", path: "r.xml" }, source)).toEqual({ reportError: "report_unavailable" });
});`,
  );
  const child = spawnSync(process.execPath, ["test", "--timeout=0", file], { encoding: "utf8" });
  assert.equal(child.status, 0, child.stderr);
});
