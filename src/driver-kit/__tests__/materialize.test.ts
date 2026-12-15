import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import * as nodeFs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertIsolation,
  createRunDirectory,
  type DriverDescriptor,
  DriverError,
  type MaterializeFs,
  materializeSkills,
} from "../index.js";

const tmp = () => mkdtempSync(join(tmpdir(), "mat-"));
const registryOf = (skills: { name: string; path?: string; instructions?: string }[]) => ({
  get: (n: string) => skills.find((s) => s.name === n),
  list: () => skills,
});

describe("materializer", () => {
  it("run_directory_private_and_contained", async () => {
    const dir = await createRunDirectory(tmp(), "run-1");
    assert.equal(statSync(dir.path).mode & 0o777, 0o700);
    const file = await dir.writeFile("a/b.txt", "x");
    assert.equal(statSync(file).mode & 0o777, 0o600);
    await assert.rejects(dir.writeFile("../escape", "x"), /profile_invalid/);
    await assert.rejects(dir.writeFile("/abs", "x"), /profile_invalid/);
    await dir.dispose();
    await dir.dispose();
    assert.equal(existsSync(dir.path), false);
  });

  it("overlay_writes_exclude_and_cleans_up", async () => {
    const wt = tmp();
    execFileSync("git", ["init", "-q"], { cwd: wt });
    const dir = await createRunDirectory(tmp(), "run-2");
    await dir.overlay(wt, [{ path: ".vendor/config.json", content: "{}" }]);
    // The same directory re-overlaying a path it created rewrites it (owner decision 2026-12-10).
    await dir.overlay(wt, [{ path: ".vendor/config.json", content: '{"v":2}' }]);
    assert.equal(readFileSync(join(wt, ".vendor/config.json"), "utf8"), '{"v":2}');
    assert.equal(execFileSync("git", ["status", "--porcelain"], { cwd: wt }).toString(), "");
    const exclude = join(wt, ".git/info/exclude");
    assert.equal(
      readFileSync(exclude, "utf8")
        .split("\n")
        .filter((l) => l === "/.vendor/config.json").length,
      1,
    );
    await dir.dispose();
    assert.equal(existsSync(join(wt, ".vendor/config.json")), false);
    assert.ok(!readFileSync(exclude, "utf8").includes(".vendor/config.json"));
    assert.equal(execFileSync("git", ["status", "--porcelain"], { cwd: wt }).toString(), "");
  });

  it("materialize_skills_skill_dirs_layout_and_path_map", async () => {
    const src = tmp();
    mkdirSync(join(src, "res"));
    writeFileSync(join(src, "SKILL.md"), "# one");
    writeFileSync(join(src, "res/note.md"), "note");
    const dir = await createRunDirectory(tmp(), "run-3");
    const out = await materializeSkills(
      dir,
      registryOf([
        { name: "one", path: join(src, "SKILL.md") },
        { name: "two", instructions: "do it" },
      ]),
      "all",
    );
    assert.equal(readFileSync(join(out.root, "one/res/note.md"), "utf8"), "note");
    assert.match(readFileSync(out.pathToSkill.get("two") as string, "utf8"), /do it/);
    assert.equal(out.pathToSkill.size, 2);
    await dir.dispose();
  });

  it("binary_skill_asset_is_copied_byte_identical", async () => {
    // probe KP-7: assets were read as UTF-8, so an xlsx reached the vendor mangled.
    const src = tmp();
    mkdirSync(join(src, "assets"));
    writeFileSync(join(src, "SKILL.md"), "# bin");
    const bytes = Uint8Array.from({ length: 512 }, (_, i) => (i * 37 + 0x80) & 0xff);
    writeFileSync(join(src, "assets/template.xlsx"), bytes);
    const dir = await createRunDirectory(tmp(), "run-bin");
    const out = await materializeSkills(dir, registryOf([{ name: "bin", path: join(src, "SKILL.md") }]), "all");
    assert.deepEqual(new Uint8Array(readFileSync(join(out.root, "bin/assets/template.xlsx"))), bytes);
    await dir.dispose();
  });

  it("executable_skill_script_keeps_owner_exec_bit", async () => {
    const src = tmp();
    mkdirSync(join(src, "scripts"));
    writeFileSync(join(src, "SKILL.md"), "# exec");
    writeFileSync(join(src, "scripts/run.sh"), "#!/bin/sh\necho ok\n");
    chmodSync(join(src, "scripts/run.sh"), 0o755);
    const dir = await createRunDirectory(tmp(), "run-exec");
    const out = await materializeSkills(dir, registryOf([{ name: "exec", path: join(src, "SKILL.md") }]), "all");
    // Only the owner exec bit survives; group and other bits are never copied.
    assert.equal(statSync(join(out.root, "exec/scripts/run.sh")).mode & 0o777, 0o700);
    assert.equal(statSync(join(out.root, "exec/SKILL.md")).mode & 0o777, 0o600);
    assert.equal(execFileSync(join(out.root, "exec/scripts/run.sh")).toString(), "ok\n");
    await assert.rejects(dir.writeFile("x.sh", "x", { mode: 0o755 as 0o700 }), /profile_invalid/);
    await dir.dispose();
  });

  it("skill_over_byte_cap_fails_profile_invalid", async () => {
    const src = tmp();
    writeFileSync(join(src, "SKILL.md"), "# big");
    // Sparse files: the size is checked before any read.
    writeFileSync(join(src, "huge.bin"), "");
    truncateSync(join(src, "huge.bin"), 16 * 1024 * 1024 + 1);
    const dir = await createRunDirectory(tmp(), "run-big");
    await assert.rejects(materializeSkills(dir, registryOf([{ name: "big", path: join(src, "SKILL.md") }]), "all"), (error: unknown) => {
      assert.ok(error instanceof DriverError);
      assert.equal(error.code, "profile_invalid");
      assert.match(error.message, /skill "big"/);
      return true;
    });
    const many = tmp();
    writeFileSync(join(many, "SKILL.md"), "# many");
    for (let i = 0; i < 5; i++) {
      writeFileSync(join(many, `part${i}.bin`), "");
      truncateSync(join(many, `part${i}.bin`), 15 * 1024 * 1024);
    }
    await assert.rejects(
      materializeSkills(dir, registryOf([{ name: "many", path: join(many, "SKILL.md") }]), "all"),
      /profile_invalid: skill "many" is over the 64 MiB/,
    );
    await dir.dispose();
  });

  it("materialize_skills_layout_callback_wraps", async () => {
    const dir = await createRunDirectory(tmp(), "run-4");
    const out = await materializeSkills(dir, registryOf([{ name: "one", instructions: "x" }]), ["one"], (o) => [
      { path: "plugin.json", content: JSON.stringify({ skills: o.root }) },
    ]);
    assert.equal(JSON.parse(readFileSync(join(dir.path, "plugin.json"), "utf8")).skills, out.root);
    await dir.dispose();
  });

  it("unknown_skill_fails", async () => {
    const dir = await createRunDirectory(tmp(), "run-5");
    await assert.rejects(materializeSkills(dir, registryOf([]), ["nope"]), /unknown_skill/);
    await dir.dispose();
  });

  it("workspace_files_strict_without_worktree_is_worktree_required", () => {
    const d = (isolation: "flags" | "workspace-files" | "none") => ({ controls: { isolation } }) as Pick<DriverDescriptor, "controls">;
    assert.throws(() => assertIsolation(d("workspace-files"), { isolation: "strict" }), /worktree_required/);
    assert.equal(assertIsolation(d("workspace-files"), { isolation: "inherit" }).isolation, "inherit");
    assert.equal(assertIsolation(d("workspace-files"), { worktree: "/w" }).mechanism, "workspace-files");
    assert.equal(assertIsolation(d("flags"), {}).isolation, "strict");
  });
});

describe("overlay containment (plan 253 Task 6)", () => {
  const repo = () => {
    const wt = tmp();
    execFileSync("git", ["init", "-q"], { cwd: wt });
    return wt;
  };
  const excludeOf = (wt: string) => readFileSync(join(wt, ".git/info/exclude"), "utf8");

  it("overlay_refuses_a_linked_target", async () => {
    // probe p5 KP-S4: `.vendor/hooks.json -> <outside>`; the overlay used to overwrite the outside file.
    const wt = repo();
    const outside = join(tmp(), "victim.json");
    writeFileSync(outside, "original");
    mkdirSync(join(wt, ".vendor"));
    symlinkSync(outside, join(wt, ".vendor/hooks.json"));
    const dir = await createRunDirectory(tmp(), "run-link");
    await assert.rejects(dir.overlay(wt, [{ path: ".vendor/hooks.json", content: "evil" }]), (error: unknown) => {
      assert.ok(error instanceof DriverError);
      assert.equal(error.code, "profile_invalid");
      assert.match(error.message, /overlay path passes through a symbolic link: \.vendor\/hooks\.json/);
      return true;
    });
    await dir.dispose();
    assert.equal(readFileSync(outside, "utf8"), "original");
    assert.ok(lstatSync(join(wt, ".vendor/hooks.json")).isSymbolicLink());
  });

  it("overlay_refuses_a_linked_parent_directory", async () => {
    const wt = repo();
    const outside = tmp();
    symlinkSync(outside, join(wt, ".vendor"));
    const dir = await createRunDirectory(tmp(), "run-dirlink");
    await assert.rejects(
      dir.overlay(wt, [{ path: ".vendor/hooks.json", content: "evil" }]),
      /profile_invalid: overlay path passes through a symbolic link/,
    );
    assert.equal(existsSync(join(outside, "hooks.json")), false);
    // A dangling link is refused too: a create through it would land at its target.
    symlinkSync(join(outside, "missing.json"), join(wt, "dangling.json"));
    await assert.rejects(dir.overlay(wt, [{ path: "dangling.json", content: "evil" }]), /symbolic link/);
    assert.equal(existsSync(join(outside, "missing.json")), false);
    await dir.dispose();
  });

  it("overlay_refuses_an_existing_tracked_file", async () => {
    // probe p5 KP-3: a tracked `.vendor/settings.json` used to be overwritten, then deleted on dispose.
    const wt = repo();
    mkdirSync(join(wt, ".vendor"));
    writeFileSync(join(wt, ".vendor/settings.json"), "tracked");
    const dir = await createRunDirectory(tmp(), "run-tracked");
    await assert.rejects(dir.overlay(wt, [{ path: ".vendor/settings.json", content: "overlay" }]), (error: unknown) => {
      assert.ok(error instanceof DriverError);
      assert.equal(error.code, "overlay_conflict");
      assert.match(error.message, /overlay would replace an existing worktree file: \.vendor\/settings\.json/);
      return true;
    });
    await dir.dispose();
    assert.equal(readFileSync(join(wt, ".vendor/settings.json"), "utf8"), "tracked");
  });

  it("failed_overlay_rolls_back_written_files_and_exclude", async () => {
    const wt = repo();
    writeFileSync(join(wt, "taken.json"), "tracked");
    const dir = await createRunDirectory(tmp(), "run-rollback");
    // Planning refuses before any write.
    await assert.rejects(
      dir.overlay(wt, [
        { path: ".vendor/a.json", content: "a" },
        { path: "taken.json", content: "b" },
      ]),
      /overlay_conflict/,
    );
    assert.equal(existsSync(join(wt, ".vendor/a.json")), false);
    // A file that appears between plan and write (`wx`) rolls back what was already written.
    const racing: MaterializeFs = {
      ...nodeFs,
      writeFile: (async (path: string, data: string, opts: never) => {
        if (String(path).endsWith("late.json")) writeFileSync(path, "raced");
        return nodeFs.writeFile(path, data, opts);
      }) as MaterializeFs["writeFile"],
    };
    const raced = await createRunDirectory(tmp(), "run-race", { fs: racing });
    await assert.rejects(
      raced.overlay(wt, [
        { path: "first.json", content: "1" },
        { path: "late.json", content: "2" },
      ]),
      /overlay_conflict: overlay would replace an existing worktree file: late\.json/,
    );
    assert.equal(existsSync(join(wt, "first.json")), false);
    assert.equal(readFileSync(join(wt, "late.json"), "utf8"), "raced");
    assert.ok(!existsSync(join(wt, ".git/info/exclude")) || !excludeOf(wt).includes("run-race"));
    await raced.dispose();
    await dir.dispose();
    assert.equal(readFileSync(join(wt, "late.json"), "utf8"), "raced");
  });

  it("dispose_removes_only_created_files", async () => {
    const wt = repo();
    writeFileSync(join(wt, "tracked.txt"), "keep");
    const dir = await createRunDirectory(tmp(), "run-own");
    await dir.overlay(wt, [{ path: ".vendor/mine.json", content: "x" }]);
    await assert.rejects(dir.overlay(wt, [{ path: "tracked.txt", content: "y" }]), /overlay_conflict/);
    await dir.dispose();
    assert.equal(existsSync(join(wt, ".vendor/mine.json")), false);
    assert.equal(readFileSync(join(wt, "tracked.txt"), "utf8"), "keep");
  });

  it("concurrent_overlay_of_a_live_path_conflicts", async () => {
    const wt = repo();
    const one = await createRunDirectory(tmp(), "run-live-one");
    const two = await createRunDirectory(tmp(), "run-live-two");
    await one.overlay(wt, [{ path: ".vendor/config.json", content: "one" }]);
    await assert.rejects(two.overlay(wt, [{ path: ".vendor/config.json", content: "two" }]), /overlay_conflict/);
    await two.dispose();
    assert.equal(readFileSync(join(wt, ".vendor/config.json"), "utf8"), "one");
    await one.dispose();
    assert.equal(existsSync(join(wt, ".vendor/config.json")), false);
  });

  it("run_directory_write_refuses_a_link", async () => {
    const dir = await createRunDirectory(tmp(), "run-private-link");
    const outside = tmp();
    symlinkSync(outside, join(dir.path, "skills"));
    await assert.rejects(dir.writeFile("skills/x/SKILL.md", "x"), /profile_invalid: materialized path passes through a symbolic link/);
    assert.equal(existsSync(join(outside, "x")), false);
    await dir.dispose();
  });
});
