import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { loadWorkSkills, MAX_SKILL_FILE_BYTES, WORK_SKILL_NAMES, WORK_SKILL_REQUIRES_TOOLS } from "../index.js";

const packageRoot = resolve(import.meta.dirname, "../../..");
const script = resolve(packageRoot, "../../../scripts/vendor-hermes-skills.mjs");

describe("loadWorkSkills", () => {
  it("returns four vendored skills that require work_exec", () => {
    const skills = loadWorkSkills();
    assert.deepEqual(
      skills.map((skill) => skill.name),
      [...WORK_SKILL_NAMES],
    );
    for (const skill of skills) {
      assert.ok(skill.description);
      assert.ok(skill.instructions);
      assert.deepEqual(skill.requiresTools, [...WORK_SKILL_REQUIRES_TOOLS]);
      assert.equal(skill.toolNames, undefined, "a missing tool hides the skill; it never fails the run");
    }
  });

  it("throws when a SKILL.md exceeds the byte cap", () => {
    const root = mkdtempSync(join(tmpdir(), "prism-work-skills-"));
    for (const name of WORK_SKILL_NAMES) {
      const dir = join(root, "skills/productivity", name);
      mkdirSync(dir, { recursive: true });
      const pad = name === "docx" ? "x".repeat(MAX_SKILL_FILE_BYTES) : "ok";
      writeFileSync(join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: d\n---\n${pad}\n`);
    }
    assert.throws(() => loadWorkSkills({ vendorRoot: root }), /exceeds/);
  });

  it("vendor-lock SHA is 40-hex and LICENSE is MIT Nous Research", () => {
    const lock = JSON.parse(readFileSync(join(packageRoot, "vendor-lock.json"), "utf8")) as {
      repo: string;
      sha: string;
      paths: string[];
      license: string;
    };
    assert.match(lock.sha, /^[a-f0-9]{40}$/);
    assert.equal(lock.license, "MIT");
    assert.equal(lock.repo, "NousResearch/hermes-agent");
    const license = readFileSync(join(packageRoot, "vendor/hermes-agent/LICENSE"), "utf8");
    assert.match(license, /MIT License/);
    assert.match(license, /Nous Research/);
  });
});

describe("vendor-hermes-skills", () => {
  it("dry-run fails if a required path is missing", () => {
    const source = mkdtempSync(join(tmpdir(), "prism-hermes-src-"));
    for (const name of ["docx", "xlsx", "powerpoint"]) {
      const dir = join(source, "skills/productivity", name);
      mkdirSync(join(dir, "scripts"), { recursive: true });
      writeFileSync(join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: d\nlicense: MIT\n---\nbody\n`);
      writeFileSync(join(dir, "LICENSE"), "MIT License\nCopyright (c) 2025 Nous Research\n");
      writeFileSync(join(dir, "scripts/noop.py"), "print(0)\n");
    }
    const result = spawnSync(process.execPath, [script, "--dry-run", "--source", source], { encoding: "utf8" });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /missing skills\/productivity\/pdf/);
  });
});

describe("work skill script root (plan 251 Task 6)", () => {
  it("skills_name_their_script_root", () => {
    for (const skill of loadWorkSkills()) {
      const first = (skill.instructions ?? "").split("\n")[0] ?? "";
      assert.ok(
        first.startsWith(
          `Scripts for this skill are in /opt/prism-work/skills/skills/productivity/${skill.name}/scripts; run them with work_exec`,
        ),
        first,
      );
    }
    const custom = loadWorkSkills({ skillsRoot: "/srv/skills/" });
    assert.ok(
      custom.every((skill) =>
        (skill.instructions ?? "").startsWith(`Scripts for this skill are in /srv/skills/skills/productivity/${skill.name}/scripts;`),
      ),
    );
    assert.throws(() => loadWorkSkills({ skillsRoot: "relative" }), /absolute/);
  });

  it("example_scripts_exist_in_the_vendored_tree", () => {
    const vendor = resolve(packageRoot, "vendor/hermes-agent");
    for (const skill of loadWorkSkills({ skillsRoot: vendor })) {
      const script = /args: \["([^"]+)"/.exec(skill.instructions ?? "")?.[1];
      assert.ok(script && existsSync(script), `${skill.name}: ${script}`);
    }
  });
});
