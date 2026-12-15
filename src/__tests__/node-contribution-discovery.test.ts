import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { lstat, mkdir, mkdtemp, open, readFile, realpath, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HARD_MAX_SKILL_INSTRUCTION_BYTES, PackageLoadError } from "../index.js";
import { discoverContributions, loadSkillDirectory } from "../node/contribution-discovery.js";

async function makeRoot(prefix: string): Promise<string> {
  return mkdtemp(join(tmpdir(), `prism-disc-${prefix}-`));
}

async function writeFileDeep(path: string, text: string): Promise<void> {
  const dir = path.split("/").slice(0, -1).join("/");
  await mkdir(dir, { recursive: true });
  await writeFile(path, text, "utf8");
}

describe("discoverContributions", () => {
  it("discovers a workspace skill with parsed Skill fields and origin workspace", async () => {
    const root = await makeRoot("ws-skill");
    await writeFileDeep(
      `${root}/.agents/skills/my-skill/SKILL.md`,
      "---\nname: my-skill\ndescription: greets\ntoolNames: [greet-tool]\n---\n\nsay hi\n",
    );

    const found = await discoverContributions({ kinds: ["skill"], workspaceRoot: root });

    assert.equal(found.length, 1);
    const entry = found[0];
    assert.equal(entry.kind, "skill");
    assert.equal(entry.name, "my-skill");
    assert.equal(entry.origin, "workspace");
    assert.equal(entry.skill?.description, "greets");
    assert.deepEqual([...(entry.skill?.toolNames ?? [])], ["greet-tool"]);
    assert.match(entry.skill?.instructions ?? "", /^say hi/);
  });

  it("missing kind directory returns no entries and does not throw", async () => {
    const root = await makeRoot("missing");
    const found = await discoverContributions({ kinds: ["skill", "tool"], workspaceRoot: root });
    assert.equal(found.length, 0);
  });

  it("discovers a tool dir via manifest.json as a declaration", async () => {
    const root = await makeRoot("tool");
    await writeFileDeep(
      `${root}/.agents/tools/my-tool/manifest.json`,
      JSON.stringify({ name: "my-tool", module: "@scope/my-tool", exportName: "default", metadata: { x: 1 } }),
    );

    const found = await discoverContributions({ kinds: ["tool"], workspaceRoot: root });

    assert.equal(found.length, 1);
    assert.equal(found[0].kind, "tool");
    assert.equal(found[0].declaration?.module, "@scope/my-tool");
    assert.equal(found[0].declaration?.exportName, "default");
    assert.deepEqual(found[0].declaration?.metadata, { x: 1 });
  });

  it("performs no import(); file content is read, not module-loaded", async () => {
    // A skill file containing JS-like text is never evaluated as code.
    const root = await makeRoot("noeval");
    await writeFileDeep(`${root}/.agents/skills/j-skill/SKILL.md`, "---\nname: j-skill\n---\nrequire('fs')\nprocess.exit(1)\n");
    const found = await discoverContributions({ kinds: ["skill"], workspaceRoot: root });
    assert.equal(found.length, 1);
    assert.match(found[0].skill?.instructions ?? "", /require\('fs'\)/);
  });

  it("untrusted workspace root yields no entries and does not throw; kind-root not read", async () => {
    const root = await makeRoot("untrusted");
    await writeFileDeep(`${root}/.agents/skills/s/SKILL.md`, "---\nname: s\n---\nb\n");
    const checked: string[] = [];
    const trust = {
      check: (req: { target: string }) => {
        checked.push(req.target);
        return { trusted: false, reason: "nope" };
      },
    };

    const found = await discoverContributions({ kinds: ["skill"], workspaceRoot: root, trust });

    assert.equal(found.length, 0);
    assert.ok(
      checked.some((t) => t.endsWith(".agents/skills")),
      "kind-root was trust-checked",
    );
  });

  it("trusted workspace root invokes permission per directory read inside the root", async () => {
    const root = await makeRoot("perm");
    await writeFileDeep(`${root}/.agents/skills/a/SKILL.md`, "---\nname: a\n---\nb\n");
    await writeFileDeep(`${root}/.agents/skills/b/SKILL.md`, "---\nname: b\n---\nb\n");
    const checked: string[] = [];
    const permission = {
      check: (req: { kind: string; action: string; target: string }) => {
        checked.push(`${req.kind}:${req.action}:${req.target}`);
        return { allowed: true };
      },
    };

    const found = await discoverContributions({ kinds: ["skill"], workspaceRoot: root, permission });

    assert.equal(found.length, 2);
    assert.ok(
      checked.every((c) => c.startsWith("resource:load:")),
      "every read gated by permission",
    );
  });

  it("symlink escaping the workspace kind-root is excluded", async () => {
    const root = await makeRoot("symlink");
    const outside = await mkdtemp(join(tmpdir(), "prism-outside-"));
    await writeFileDeep(`${outside}/SKILL.md`, "---\nname: escaped\n---\nb\n");
    await mkdir(`${root}/.agents/skills`, { recursive: true });
    await symlink(outside, `${root}/.agents/skills/escaped`, "dir");

    const found = await discoverContributions({ kinds: ["skill"], workspaceRoot: root });

    assert.equal(found.length, 0);
  });

  it("skips an oversized SKILL.md instead of failing the scan", async () => {
    const root = await makeRoot("oversize");
    await writeFileDeep(`${root}/.agents/skills/big/SKILL.md`, `---\nname: big\n---\n${"x".repeat(HARD_MAX_SKILL_INSTRUCTION_BYTES + 1)}`);

    const found = await discoverContributions({ kinds: ["skill"], workspaceRoot: root });

    assert.equal(found.length, 0);
  });

  it("skips a skill entry file symlink escaping its contribution directory", async () => {
    const root = await makeRoot("skill-file-link");
    const outside = await mkdtemp(join(tmpdir(), "prism-outside-skill-"));
    await writeFileDeep(`${outside}/SKILL.md`, "---\nname: escaped\n---\nb\n");
    await mkdir(`${root}/.agents/skills/escaped`, { recursive: true });
    await symlink(`${outside}/SKILL.md`, `${root}/.agents/skills/escaped/SKILL.md`);

    const found = await discoverContributions({ kinds: ["skill"], workspaceRoot: root });

    assert.equal(found.length, 0);
  });

  it("skips a manifest entry file symlink escaping its contribution directory", async () => {
    const root = await makeRoot("manifest-file-link");
    const outside = await mkdtemp(join(tmpdir(), "prism-outside-manifest-"));
    await writeFileDeep(`${outside}/manifest.json`, JSON.stringify({ name: "escaped", module: "x" }));
    await mkdir(`${root}/.agents/tools/escaped`, { recursive: true });
    await symlink(`${outside}/manifest.json`, `${root}/.agents/tools/escaped/manifest.json`);

    const found = await discoverContributions({ kinds: ["tool"], workspaceRoot: root });

    assert.equal(found.length, 0);
  });

  it("no global root is scanned; only the workspace root is touched", async () => {
    const root = await makeRoot("noglobal");
    await writeFileDeep(`${root}/.agents/skills/only-ws/SKILL.md`, "---\nname: only-ws\n---\nb\n");
    const checked: string[] = [];
    const trust = {
      check: (req: { target: string }) => {
        checked.push(req.target);
        return { trusted: true };
      },
    };

    const found = await discoverContributions({ kinds: ["skill"], workspaceRoot: root, trust });

    assert.equal(found.length, 1);
    assert.equal(found[0].name, "only-ws");
    assert.ok(
      checked.every((t) => t.startsWith(root)),
      "only workspace paths were checked",
    );
  });

  it("three roots with a colliding skill name: later root wins and reports origin", async () => {
    const root1 = await makeRoot("root1");
    const root2 = await makeRoot("root2");
    const root3 = await makeRoot("root3");

    // root1: global flat
    await writeFileDeep(`${root1}/collide/SKILL.md`, "---\nname: collide\ndescription: from-root-1\n---\nbody 1");
    // root2: global flat
    await writeFileDeep(`${root2}/collide/SKILL.md`, "---\nname: collide\ndescription: from-root-2\n---\nbody 2");
    // root3: workspace root (.agents/skills/collide/SKILL.md)
    await writeFileDeep(`${root3}/.agents/skills/collide/SKILL.md`, "---\nname: collide\ndescription: from-workspace\n---\nbody ws");

    const found = await discoverContributions({
      kinds: ["skill"],
      roots: [
        { dir: root1, origin: "global", layout: "flat" },
        { dir: root2, origin: "global", layout: "flat" },
      ],
      workspaceRoot: root3,
    });

    assert.equal(found.length, 1);
    assert.equal(found[0].name, "collide");
    assert.equal(found[0].origin, "workspace");
    assert.equal(found[0].skill?.description, "from-workspace");
    assert.equal(found[0].skill?.path, `${root3}/.agents/skills/collide/SKILL.md`);

    // Now test without workspaceRoot so root2 wins over root1
    const foundRootsOnly = await discoverContributions({
      kinds: ["skill"],
      roots: [
        { dir: root1, origin: "global", layout: "flat" },
        { dir: root2, origin: "global", layout: "flat" },
      ],
    });

    assert.equal(foundRootsOnly.length, 1);
    assert.equal(foundRootsOnly[0].name, "collide");
    assert.equal(foundRootsOnly[0].origin, "global");
    assert.equal(foundRootsOnly[0].skill?.description, "from-root-2");
    assert.equal(foundRootsOnly[0].skill?.path, `${root2}/collide/SKILL.md`);
  });

  it("flat vs kind-dir layouts: kind-dir scans <dir>/skills/<name>/SKILL.md", async () => {
    const kindDirRoot = await makeRoot("kind-dir-root");
    const flatRoot = await makeRoot("flat-root");

    await writeFileDeep(`${kindDirRoot}/skills/kd-skill/SKILL.md`, "---\nname: kd-skill\n---\nkd");
    await writeFileDeep(`${flatRoot}/flat-skill/SKILL.md`, "---\nname: flat-skill\n---\nflat");

    const found = await discoverContributions({
      kinds: ["skill"],
      roots: [
        { dir: kindDirRoot, origin: "global", layout: "kind-dir" },
        { dir: flatRoot, origin: "global", layout: "flat" },
      ],
    });

    assert.equal(found.length, 2);
    const names = found.map((f) => f.name).sort();
    assert.deepEqual(names, ["flat-skill", "kd-skill"]);
  });

  it("skips a symlink escaping a root in roots option", async () => {
    const root = await makeRoot("roots-symlink");
    const outside = await mkdtemp(join(tmpdir(), "prism-outside-roots-"));
    await writeFileDeep(`${outside}/SKILL.md`, "---\nname: escaped\n---\nescaped\n");
    await symlink(outside, `${root}/escaped`, "dir");

    const found = await discoverContributions({
      kinds: ["skill"],
      roots: [{ dir: root, origin: "global", layout: "flat" }],
    });

    assert.equal(found.length, 0);
  });

  it("contribution-discovery subpath is declared in package exports", async () => {
    const packageJson = JSON.parse(await readFile("package.json", "utf8")) as { exports: Record<string, unknown> };
    assert.deepEqual(packageJson.exports["./node/contribution-discovery"], "./src/node/contribution-discovery.ts");
  });
});

describe("loadSkillDirectory", () => {
  it("loads `<dir>/<name>/SKILL.md` files sorted by name and skips non-skill entries", async () => {
    const dir = await makeRoot("skilldir");
    await writeFileDeep(`${dir}/zeta/SKILL.md`, "---\nname: zeta\n---\nz body\n");
    await writeFileDeep(`${dir}/alpha/SKILL.md`, "---\nname: alpha\ndescription: a\n---\nalpha body\n");
    await mkdir(`${dir}/not-a-skill`, { recursive: true });
    await writeFile(`${dir}/stray.md`, "ignored");

    const skills = await loadSkillDirectory(dir);

    assert.deepEqual(
      skills.map((s) => s.name),
      ["alpha", "zeta"],
    );
    assert.equal(skills[0].description, "a");
    assert.equal(skills[0].path, `${dir}/alpha/SKILL.md`);
    assert.match(skills[0].instructions ?? "", /^alpha body/);
  });

  it("throws when the directory is not a readable skill directory", async () => {
    await assert.rejects(loadSkillDirectory(join(tmpdir(), "prism-missing-skill-dir")), /No readable skill directory at/);
  });

  it("rejects a SKILL.md over the byte cap, including an overridden cap", async () => {
    const dir = await makeRoot("skillcap");
    await writeFileDeep(`${dir}/big/SKILL.md`, `---\nname: big\n---\n${"x".repeat(200)}\n`);

    await assert.rejects(
      loadSkillDirectory(dir, { maxSkillBytes: 100 }),
      (error) => error instanceof PackageLoadError && error.code === "skill_too_large",
    );
    assert.equal((await loadSkillDirectory(dir)).length, 1);
  });

  it("skips a skill directory symlink escaping the supplied root", async () => {
    const dir = await makeRoot("skill-link");
    const outside = await mkdtemp(join(tmpdir(), "prism-outside-skilldir-"));
    await writeFileDeep(`${outside}/SKILL.md`, "---\nname: escaped\n---\nb\n");
    await symlink(outside, `${dir}/escaped`, "dir");

    assert.deepEqual(await loadSkillDirectory(dir), []);
  });
});

// Plan 256 Task 7: SKILL.md is opened without blocking, type- and size-checked on the handle, and read
// to at most the cap + 1; each entry costs one realpath for its directory and one for its file.
describe("bounded skill reads (plan 256 Task 7)", () => {
  async function sparseFile(path: string, bytes: number): Promise<void> {
    await mkdir(path.split("/").slice(0, -1).join("/"), { recursive: true });
    const handle = await open(path, "w");
    await handle.truncate(bytes);
    await handle.close();
  }

  it.skipIf(process.platform === "win32")(
    "fifo_skill_file_is_skipped",
    async () => {
      const root = await makeRoot("fifo");
      await writeFileDeep(`${root}/.agents/skills/ok/SKILL.md`, "---\nname: ok\n---\nbody\n");
      await mkdir(`${root}/.agents/skills/x`, { recursive: true });
      execFileSync("mkfifo", [`${root}/.agents/skills/x/SKILL.md`], { timeout: 5_000 });
      await mkdir(`${root}/lib/fifo`, { recursive: true });
      execFileSync("mkfifo", [`${root}/lib/fifo/SKILL.md`], { timeout: 5_000 });

      const found = await discoverContributions({ kinds: ["skill"], workspaceRoot: root });
      assert.deepEqual(
        found.map((c) => c.name),
        ["ok"],
      );
      assert.deepEqual(await loadSkillDirectory(`${root}/lib`), []);
    },
    5_000,
  );

  it("oversize_skill_is_skipped_without_reading", async () => {
    const root = await makeRoot("sparse");
    await sparseFile(`${root}/.agents/skills/huge/SKILL.md`, 1024 ** 3);
    const before = process.memoryUsage().rss;

    const found = await discoverContributions({ kinds: ["skill"], workspaceRoot: root });

    assert.deepEqual(found, []);
    assert.ok(process.memoryUsage().rss - before < 64 * 1024 ** 2, "a 1 GiB skill file must not be read");
  });

  it("skill_dir_reader_rejects_oversize_with_skill_too_large", async () => {
    const dir = await makeRoot("sparse-dir");
    await sparseFile(`${dir}/huge/SKILL.md`, 1024 ** 3);

    await assert.rejects(loadSkillDirectory(dir), (error) => error instanceof PackageLoadError && error.code === "skill_too_large");
  });

  it("a SKILL.md exactly at the cap is read; one byte over is refused", async () => {
    const dir = await makeRoot("cap-edge");
    const head = "---\nname: edge\n---\n";
    await writeFileDeep(`${dir}/edge/SKILL.md`, head + "x".repeat(100 - head.length));

    assert.equal((await loadSkillDirectory(dir, { maxSkillBytes: 100 })).length, 1);
    await assert.rejects(
      loadSkillDirectory(dir, { maxSkillBytes: 99 }),
      (error) => error instanceof PackageLoadError && error.code === "skill_too_large",
    );
  });

  it("directory_named_skill_md_is_skipped", async () => {
    const root = await makeRoot("dir-skill");
    await mkdir(`${root}/.agents/skills/x/SKILL.md`, { recursive: true });
    await writeFileDeep(`${root}/.agents/skills/ok/SKILL.md`, "---\nname: ok\n---\nbody\n");
    await mkdir(`${root}/lib/x/SKILL.md`, { recursive: true });

    const found = await discoverContributions({ kinds: ["skill"], workspaceRoot: root });
    assert.deepEqual(
      found.map((c) => c.name),
      ["ok"],
    );
    assert.deepEqual(await loadSkillDirectory(`${root}/lib`), []);
  });

  it("discovery_realpath_calls_per_entry_at_most_two", async () => {
    const root = await makeRoot("count");
    const entries = 4;
    for (let i = 0; i < entries; i++) {
      await writeFileDeep(`${root}/.agents/skills/s${i}/SKILL.md`, `---\nname: s${i}\n---\nbody\n`);
    }
    await writeFile(`${root}/.agents/skills/stray.md`, "not a skill dir");
    let realpaths = 0;
    let lstats = 0;
    const fs = {
      realpath: (path: string) => {
        realpaths++;
        return realpath(path);
      },
      lstat: (path: string) => {
        lstats++;
        return lstat(path);
      },
    };

    const found = await discoverContributions({ kinds: ["skill"], workspaceRoot: root, fs });

    assert.equal(found.length, entries);
    // One for the scan root, then at most two per entry (the stray file included).
    assert.ok(realpaths <= 1 + 2 * (entries + 1), `realpath calls: ${realpaths}`);
    assert.equal(lstats, 0);
  });
});
