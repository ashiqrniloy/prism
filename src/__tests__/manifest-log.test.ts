import { afterAll, describe, it } from "bun:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { appendFile, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { join, resolve } from "node:path";
import { Readable, Writable } from "node:stream";
import { runManifestCommand } from "../cli-manifest.js";
import {
  assignSlot,
  configure,
  install,
  readManifestLog,
  remove,
  scopeDirs,
  setEnabled,
  update,
  writeManifest,
} from "../manifest/index.js";

const temps: string[] = [];
afterAll(async () => {
  for (const dir of temps) await rm(dir, { recursive: true, force: true });
});

async function place() {
  const base = await mkdtemp(join(tmpdir(), "prism-log-"));
  temps.push(base);
  const root = join(base, "project");
  const home = join(base, "home");
  await mkdir(home);
  const dirs = scopeDirs({ scope: "project", root });
  return { base, root, home, dirs, log: join(dirs.base, "manifest-log.jsonl"), options: { scope: "project", root, home } as const };
}

const FIXTURE = resolve("src/__tests__/fixtures/manifest/hello-package");
const EMPTY = { version: 1, packages: [] } as const;
const digest = async (path: string) =>
  `sha256-${createHash("sha256")
    .update(await readFile(path))
    .digest("hex")}`;

describe("manifest change log", () => {
  it("every_manifest_write_appends_one_log_line", async () => {
    const { options, dirs, log } = await place();
    const name = "@acme/hello";
    const steps: [string, () => Promise<unknown>, object][] = [
      [
        "install",
        () => install(`file:${FIXTURE}`, options),
        { op: "add", packages: [{ name, version: "1.2.3", capabilities: ["host-ui"] }] },
      ],
      [
        "update",
        () => update(name, { ...options, packFrom: FIXTURE, review: () => true }),
        { op: "update", packages: [{ name, version: "1.2.3", capabilities: ["host-ui"] }] },
      ],
      [
        "configure",
        () => configure(name, { greeting: "hi" }, { ...options, trustProject: () => true }),
        { op: "config", packages: [{ name }], configKeys: ["greeting"] },
      ],
      ["assignSlot", () => assignSlot("loop", name, options), { op: "slot", slot: "loop", packages: [{ name }] }],
      ["clear slot", () => assignSlot("loop", null, options), { op: "slot", slot: "loop" }],
      ["disable", () => setEnabled(name, false, options), { op: "disable", packages: [{ name }] }],
      ["enable", () => setEnabled(name, true, options), { op: "enable", packages: [{ name }] }],
      ["remove", () => remove(name, options), { op: "remove", packages: [{ name }] }],
      ["writeManifest", () => writeManifest(dirs, EMPTY), { op: "write" }],
    ];
    let before: string | null = null;
    for (const [index, [label, run, expected]] of steps.entries()) {
      await run();
      assert.equal((await readFile(log, "utf8")).split("\n").length - 1, index + 1, label);
      const entries = await readManifestLog(dirs);
      const { at, actor, before: from, after, ...change } = entries.at(-1)!;
      assert.deepEqual(change, expected as never, label);
      assert.ok(Math.abs(Date.now() - Date.parse(at)) < 600_000, label);
      assert.equal(actor, userInfo().username);
      assert.equal(from, before, `${label}: the digests form a chain`);
      assert.equal(after, await digest(dirs.manifestPath), label);
      before = after;
    }
    // A refused change writes neither.
    await assert.rejects(setEnabled("@acme/none", true, options));
    assert.equal((await readManifestLog(dirs)).length, steps.length);
  });

  it("log_records_config_key_names_never_values", async () => {
    const { options, log } = await place();
    await install(`file:${FIXTURE}`, options);
    await configure("@acme/hello", { apiKey: "env:HELLO_KEY", greeting: "a private value" }, { ...options, trustProject: () => true });
    const text = await readFile(log, "utf8");
    assert.match(text, /"configKeys":\["apiKey","greeting"\]/);
    assert.doesNotMatch(text, /HELLO_KEY|private value/);
  });

  // Windows has no file modes; a check of it there would test nothing.
  it.skipIf(process.platform === "win32")("log_file_is_0600", async () => {
    const { dirs, log } = await place();
    await writeManifest(dirs, EMPTY);
    await writeManifest(dirs, EMPTY);
    assert.equal((await stat(log)).mode & 0o777, 0o600);
  });

  it("a_log_that_cannot_be_written_warns_and_keeps_the_manifest", async () => {
    const linked = await place();
    const victim = join(linked.base, "victim");
    await writeFile(victim, "keep");
    await mkdir(linked.dirs.base, { recursive: true });
    // A repository can ship a link at this path.
    await symlink(victim, linked.log);
    const warnings: string[] = [];
    await writeManifest(linked.dirs, EMPTY, { onWarning: (message) => warnings.push(message) });
    assert.equal(await readFile(victim, "utf8"), "keep");
    assert.ok(existsSync(linked.dirs.manifestPath));
    await assert.rejects(readManifestLog(linked.dirs));

    const directory = await place();
    await mkdir(directory.log, { recursive: true });
    await install(`file:${FIXTURE}`, { ...directory.options, onWarning: (message) => warnings.push(message) });
    assert.equal(warnings.length, 2);
    for (const warning of warnings)
      assert.match(warning, /The manifest was written, but the change could not be added to its log \(project\)/);
  });

  it("a_logger_that_throws_does_not_undo_the_change", async () => {
    const { options, dirs, log } = await place();
    await mkdir(log, { recursive: true });
    const onWarning = () => {
      throw new Error("logger down");
    };
    await install(`file:${FIXTURE}`, { ...options, onWarning });
    assert.ok(existsSync(join(dirs.packagesDir, "node_modules", "@acme", "hello")));
  });

  it("an_existing_log_becomes_private", async () => {
    const { dirs, log } = await place();
    await mkdir(dirs.base, { recursive: true });
    await writeFile(log, "", { mode: 0o644 });
    await writeManifest(dirs, EMPTY);
    assert.equal((await stat(log)).mode & 0o777, 0o600);
  });

  it("damaged_and_older_lines_are_left_out_with_a_warning", async () => {
    const { dirs, log } = await place();
    assert.deepEqual(await readManifestLog(dirs), []);
    await writeManifest(dirs, EMPTY);
    await appendFile(log, '{"at":"2026-01-01T00:00:00.000Z","op":"add","pack'); // a write cut short
    await writeManifest(dirs, EMPTY);
    const warnings: string[] = [];
    const onWarning = (message: string) => void warnings.push(message);
    assert.equal((await readManifestLog(dirs, { onWarning })).length, 2, "the entry after the torn one is whole");
    assert.match(warnings.join(), /^1 damaged line/);
    warnings.length = 0;
    await appendFile(log, `${`{"x":"${"y".repeat(1000)}"}\n`.repeat(4300)}`);
    await writeManifest(dirs, EMPTY);
    const { size } = await stat(log);
    assert.ok(size > 4 * 1024 * 1024);
    assert.equal((await readManifestLog(dirs, { onWarning })).length, 1);
    assert.match(warnings.join(), /Only the last 4 MiB/);
  });

  it("cli_prints_the_log_as_text_and_as_one_json_array", async () => {
    const { root, home, log, dirs } = await place();
    const run = async (...argv: string[]) => {
      let out = "";
      let err = "";
      const sink = (add: (text: string) => void) =>
        new Writable({
          write(chunk, _encoding, done) {
            add(String(chunk));
            done();
          },
        });
      const stdout = sink((text) => (out += text));
      const stderr = sink((text) => (err += text));
      const code = await runManifestCommand(argv, { stdout, stderr, cwd: root, home, stdin: Readable.from([]) });
      return { code, out, err };
    };
    assert.match((await run("log")).out, /^No changes are logged for the project manifest\.\n$/);
    assert.equal((await run("add", `file:${FIXTURE}`, "--yes")).code, 0);
    assert.equal((await run("config", "@acme/hello", "greeting=hi", "--trust-project")).code, 0);
    assert.equal((await run("slot", "loop", "@acme/hello")).code, 0);
    assert.equal((await run("slot", "loop", "--clear")).code, 0);
    const text = await run("log");
    const lines = text.out
      .trim()
      .split("\n")
      .map((entry) => entry.split(" ").slice(2).join(" "));
    assert.deepEqual(lines, ["add @acme/hello 1.2.3", "config @acme/hello (greeting)", "slot loop: @acme/hello", "slot loop cleared"]);
    assert.deepEqual(JSON.parse((await run("log", "--json")).out), await readManifestLog(dirs));
    assert.match((await run("log", "--user")).out, /No changes/);
    // The file can come from a repository: no control character reaches the terminal.
    await writeFile(log, `${JSON.stringify({ at: "x", op: "\u001b[2J", before: null, after: "x", actor: "\u009b" })}\n`);
    assert.equal((await run("log")).out, "x ? ?[2J\n");
  });
});
