import { test } from "bun:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The template catalog ships in the kernel tarball (`package.json` `files`), so a template that names a
 * retired package or a package that does not exist is a shipped defect. `templates_load` reads every
 * catalog directory and template file and checks imports and manifests against the live workspace set.
 */
const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const CATALOG = ["deploy", "host-cli", "host-server", "host-slack", "host-worker", "package", "provider"];

/** Retired package names the 0.13 native packages replace. */
const RETIRED = /^@arnilo\/prism-(providers|memory|work|web-tools)$/;

/** A raw credential value that must never appear in a shipped manifest. */
const SECRET_VALUE = /(sk-[A-Za-z0-9]{12,}|ghp_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|-----BEGIN [A-Z ]*PRIVATE KEY-----)/;

/** Workspace package names and exported subpaths, from the grouped `packages/<group>/<name>` layout. */
function workspaceNames(): Set<string> {
  const names = new Set<string>();
  const add = (leaf: string): void => {
    try {
      const manifest = JSON.parse(readFileSync(join(leaf, "package.json"), "utf8"));
      if (typeof manifest.name === "string" && !manifest.private) {
        names.add(manifest.name);
        for (const key of Object.keys(manifest.exports ?? {})) {
          if (key === ".") continue;
          if (key.startsWith("./")) names.add(manifest.name + key.slice(1));
        }
      }
    } catch {
      // not a package leaf
    }
  };
  add(root);
  for (const base of ["packages", "apps"]) {
    const baseDir = join(root, base);
    if (!existsSync(baseDir)) continue;
    for (const group of readdirSync(baseDir, { withFileTypes: true })) {
      if (!group.isDirectory()) continue;
      const groupDir = join(baseDir, group.name);
      if (existsSync(join(groupDir, "package.json"))) add(groupDir);
      else for (const leaf of readdirSync(groupDir, { withFileTypes: true })) if (leaf.isDirectory()) add(join(groupDir, leaf.name));
    }
  }
  return names;
}

function allFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) out.push(...allFiles(path));
    else out.push(path);
  }
  return out;
}

test("templates_load", () => {
  const dir = join(root, "templates");
  const templates = readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  assert.deepEqual(templates, CATALOG, `expected the template catalog, found ${templates.join(", ")}`);

  const names = workspaceNames();
  assert.ok(names.size >= 40, `the workspace name set must be real, got ${names.size}`);

  for (const template of templates) {
    const files = allFiles(join(dir, template));
    assert.ok(files.length > 0, `${template}: expected template files`);
    for (const file of files) {
      const rel = relative(dir, file).split(sep).join("/");
      const text = readFileSync(file, "utf8");
      assert.ok(!SECRET_VALUE.test(text), `${rel}: template carries a secret value`);
      for (const match of text.matchAll(/\b(?:from|import\s*\()\s*["'](@arnilo\/[^"']+)["']/g)) {
        const spec = match[1];
        if (spec === undefined) continue;
        assert.ok(!RETIRED.test(spec), `${rel}: names retired package ${spec}`);
        assert.ok(names.has(spec), `${rel}: ${spec} is not a live workspace export`);
      }
    }
    const packagePath = join(dir, template, "package.json.tmpl");
    if (existsSync(packagePath)) {
      const manifest = JSON.parse(readFileSync(packagePath, "utf8").replaceAll(/\{\{[A-Za-z0-9_]+\}\}/g, "placeholder"));
      assert.equal(typeof manifest.name, "string", `${template}: manifest name`);
      if (!template.startsWith("host-")) assert.equal(typeof manifest.version, "string", `${template}: manifest version`);
      for (const section of ["dependencies", "peerDependencies", "optionalDependencies"]) {
        for (const pkg of Object.keys(manifest[section] ?? {})) {
          assert.ok(!RETIRED.test(pkg), `${template}: names retired package ${pkg}`);
          if (pkg.startsWith("@arnilo/")) assert.ok(names.has(pkg), `${template}: ${pkg} is not a live workspace package`);
        }
      }
    }
  }
});
