import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { lstat, mkdir, mkdtemp, realpath, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, it } from "bun:test";
import {
  type ContainedPath,
  type ContainedPathCallOptions,
  createContainedPathResolver,
  PathContainmentError,
  requireContainedPath,
  resolveContainedPath,
  resolveContainedPathSync,
} from "../node/contained-path.js";

let D = "";
let ws = "";
let ws2 = "";
const missingRoot = join(tmpdir(), "prism-contained-path-missing-root-does-not-exist");

beforeAll(async () => {
  D = await realpath(await mkdtemp(join(tmpdir(), "prism-contained-")));
  ws = join(D, "ws");
  ws2 = join(D, "ws2");
  const out = join(D, "out");
  await mkdir(join(ws, "sub"), { recursive: true });
  await mkdir(out);
  await mkdir(ws2);
  await writeFile(join(ws, "a.txt"), "a");
  await writeFile(join(ws2, "b.txt"), "b");
  await writeFile(join(out, "secret.txt"), "secret");
  await writeFile(join(D, "q"), "q");
  await symlink("../out", join(ws, "dirlink"));
  await symlink(join(out, "secret.txt"), join(ws, "filelink"));
  await symlink(join(ws, "a.txt"), join(ws, "inlink"));
  await symlink(join(D, "nowhere"), join(ws, "dangling"));
  await symlink(join(out, "secret.txt"), join(out, "vlink"));
});

type Expect = { reason: string } | { path: string; exists: boolean; root?: string };
interface Case {
  readonly name: string;
  readonly input: () => string;
  readonly roots?: () => string[];
  readonly options?: ContainedPathCallOptions;
  readonly expect: () => Expect;
}

const CASES: readonly Case[] = [
  { name: "in-root file", input: () => "a.txt", expect: () => ({ path: join(ws, "a.txt"), exists: true }) },
  { name: ".. escape", input: () => "../out/secret.txt", expect: () => ({ reason: "outside_roots" }) },
  { name: "absolute outside path", input: () => join(D, "out", "secret.txt"), expect: () => ({ reason: "outside_roots" }) },
  { name: "in-root link to an outside file", input: () => "filelink", expect: () => ({ reason: "outside_roots" }) },
  { name: "dir link with a missing tail (TC-S6 dirlink/new)", input: () => "dirlink/new", expect: () => ({ reason: "outside_roots" }) },
  {
    name: "nofollow final link under a linked dir (TC-S6 dirlink/vlink)",
    input: () => "dirlink/vlink",
    options: { final: "nofollow" },
    expect: () => ({ reason: "outside_roots" }),
  },
  {
    name: "nofollow in-root link keeps the link path",
    input: () => "inlink",
    options: { final: "nofollow" },
    expect: () => ({ path: join(ws, "inlink"), exists: true }),
  },
  { name: "follow in-root link resolves to its target", input: () => "inlink", expect: () => ({ path: join(ws, "a.txt"), exists: true }) },
  { name: "dangling final link", input: () => "dangling", expect: () => ({ reason: "dangling_link" }) },
  {
    name: "dangling final link with nofollow is the link",
    input: () => "dangling",
    options: { final: "nofollow" },
    expect: () => ({ path: join(ws, "dangling"), exists: true }),
  },
  { name: "create under a dangling dir link", input: () => "dangling/new", expect: () => ({ reason: "dangling_link" }) },
  {
    name: "refuse over a linked intermediate dir",
    input: () => "dirlink/secret.txt",
    options: { links: "refuse" },
    expect: () => ({ reason: "link_refused" }),
  },
  {
    name: "refuse over a final in-root link",
    input: () => "inlink",
    options: { links: "refuse" },
    expect: () => ({ reason: "link_refused" }),
  },
  {
    name: "refuse allows a plain file",
    input: () => "a.txt",
    options: { links: "refuse" },
    expect: () => ({ path: join(ws, "a.txt"), exists: true }),
  },
  {
    name: "refuse allows a missing tail",
    input: () => "sub/new/f",
    options: { links: "refuse" },
    expect: () => ({ path: join(ws, "sub", "new", "f"), exists: false }),
  },
  {
    name: "lexical for a root that does not exist",
    input: () => "src/a.ts",
    roots: () => ["/workspace-prism-test-absent"],
    options: { links: "lexical" },
    expect: () => ({ path: "/workspace-prism-test-absent/src/a.ts", exists: false }),
  },
  {
    name: "lexical .. escape",
    input: () => "../etc/passwd",
    roots: () => ["/workspace-prism-test-absent"],
    options: { links: "lexical" },
    expect: () => ({ reason: "outside_roots" }),
  },
  { name: "missing root", input: () => "a.txt", roots: () => [missingRoot], expect: () => ({ reason: "root_unresolvable" }) },
  { name: "no roots", input: () => "a.txt", roots: () => [], expect: () => ({ reason: "root_unresolvable" }) },
  {
    name: "second root contains the target",
    input: () => join(ws2, "b.txt"),
    roots: () => [ws, ws2],
    expect: () => ({ path: join(ws2, "b.txt"), exists: true, root: ws2 }),
  },
  { name: "dirlink/../q opens <link target>/../q", input: () => "dirlink/../q", expect: () => ({ reason: "outside_roots" }) },
  { name: "missing tail with .. back into a dir link", input: () => "missing/../dirlink/x", expect: () => ({ reason: "outside_roots" }) },
  {
    name: "missing nested create",
    input: () => "new/deeper/f.txt",
    expect: () => ({ path: join(ws, "new", "deeper", "f.txt"), exists: false }),
  },
  {
    name: "mustExist on a missing file",
    input: () => "missing.txt",
    options: { mustExist: true },
    expect: () => ({ reason: "not_found" }),
  },
  { name: "sub/.. collapses in-root", input: () => "sub/../a.txt", expect: () => ({ path: join(ws, "a.txt"), exists: true }) },
];

function check(c: Case, got: ContainedPath, driver: string): void {
  const want = c.expect();
  const label = `${c.name} [${driver}]`;
  if ("reason" in want) {
    assert.equal(got.ok, false, label);
    if (!got.ok) assert.equal(got.reason, want.reason, label);
    return;
  }
  assert.equal(got.ok, true, `${label}: ${JSON.stringify(got)}`);
  if (!got.ok) return;
  assert.equal(got.path, want.path, label);
  assert.equal(got.exists, want.exists, label);
  if (want.root) assert.equal(got.root, want.root, label);
}

describe("resolveContainedPath", () => {
  it("contained_path_table: every driver agrees with the table", async () => {
    for (const c of CASES) {
      const roots = c.roots?.() ?? [ws];
      const options = { ...c.options, roots };
      check(c, await resolveContainedPath(c.input(), options), "async");
      check(c, resolveContainedPathSync(c.input(), options), "sync");
      check(c, await createContainedPathResolver({ roots }).resolve(c.input(), c.options), "resolver");
    }
  });

  it("result_path_is_the_path_to_open", async () => {
    const got = requireContainedPath(await resolveContainedPath("inlink", { roots: [ws] }));
    assert.equal(got.path, await realpath(join(ws, "inlink")));
    assert.equal(got.relative, "a.txt");
  });

  it("resolver_realpaths_roots_once", async () => {
    const calls: string[] = [];
    const resolver = createContainedPathResolver({
      roots: [ws, ws2],
      fs: {
        lstat,
        realpath: async (path) => {
          calls.push(path);
          return realpath(path);
        },
      },
    });
    for (let i = 0; i < 10; i++) assert.equal((await resolver.resolve("a.txt")).ok, true);
    assert.equal(calls.filter((p) => p === ws).length, 1);
    assert.equal(calls.filter((p) => p === ws2).length, 1);
  });

  it("non_enoent_error_is_unresolvable_not_outside_success", async () => {
    const eacces = () => Object.assign(new Error("denied"), { code: "EACCES" });
    const target = join(ws, "a.txt");
    const asyncResult = await resolveContainedPath(target, {
      roots: [ws],
      fs: { lstat, realpath: async (path) => (path === target ? Promise.reject(eacces()) : realpath(path)) },
    });
    assert.deepEqual(asyncResult, { ok: false, reason: "unresolvable", input: target });
    const syncResult = resolveContainedPathSync(target, {
      roots: [ws],
      fs: {
        lstatSync: () => {
          throw eacces();
        },
        realpathSync: (path) => {
          if (path === target) throw eacces();
          return realpathSync(path);
        },
      },
    });
    assert.deepEqual(syncResult, { ok: false, reason: "unresolvable", input: target });
  });

  it("requireContainedPath throws a typed error naming the input and reason", async () => {
    const result = await resolveContainedPath("filelink", { roots: [ws] });
    assert.throws(
      () => requireContainedPath(result),
      (error: unknown) =>
        error instanceof PathContainmentError &&
        error.code === "ERR_PRISM_PATH_CONTAINMENT" &&
        error.reason === "outside_roots" &&
        error.input === "filelink" &&
        !error.message.includes("secret"),
    );
  });
});
