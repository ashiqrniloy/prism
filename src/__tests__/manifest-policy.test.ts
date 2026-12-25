import { afterAll, describe, it } from "bun:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Readable, Writable } from "node:stream";
import { runManifestCommand } from "../cli-manifest.js";
import { createAgent, type ModelProvider, providerDone } from "../index.js";
import {
  configure,
  doctor,
  hashPackageClosure,
  install,
  installedPackageDir,
  list,
  loadManifest,
  ManifestError,
  type ManifestScope,
  type ManifestTrustRequest,
  type PackagePolicy,
  readManifest,
  readPackagePolicy,
  restore,
  scopeDirs,
  setEnabled,
  update,
  verify,
  writeManifest,
} from "../manifest/index.js";
import { providerPackage } from "../provider-kit/index.js";

const temps: string[] = [];
afterAll(async () => {
  for (const dir of temps) await rm(dir, { recursive: true, force: true });
});

interface Place {
  readonly root: string;
  readonly home: string;
}

async function place(): Promise<Place> {
  const base = await mkdtemp(join(tmpdir(), "prism-policy-"));
  temps.push(base);
  const root = join(base, "project");
  const home = join(base, "home");
  await mkdir(root);
  await mkdir(home);
  return { root, home };
}

/** Writes a package's files. Importing it creates `<dir>/../<mark>`, in whichever process imports it. */
async function writePackage(dir: string, name: string, mark: string, capabilities: readonly string[], version = "1.0.0"): Promise<void> {
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "package.json"), JSON.stringify({ name, version, type: "module", exports: { ".": "./index.ts" } }));
  await writeFile(
    join(dir, "index.ts"),
    `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(mark)}, "imported");
export default { name: ${JSON.stringify(name)}, version: ${JSON.stringify(version)}, requires: { api: 3 }, capabilities: ${JSON.stringify(capabilities)},
  config: { type: "object", properties: { greeting: { type: "string" } } }, setup() {} };
`,
  );
}

interface Seed {
  readonly name: string;
  readonly capabilities?: readonly string[];
  readonly enabled?: boolean;
  readonly optional?: boolean;
}

/** Puts packages in a scope the way an install leaves them, without running Bun. Returns each one's import mark. */
async function seed(where: Place, scope: ManifestScope, packages: readonly Seed[], slots?: Record<string, string>): Promise<string[]> {
  const dirs = scopeDirs({ scope, ...where });
  const entries = [];
  const marks = [];
  for (const { name, capabilities = [], ...flags } of packages) {
    const mark = join(where.home, `${scope}-${name.replaceAll("/", "_")}.imported`);
    await writePackage(installedPackageDir(dirs.packagesDir, name), name, mark, capabilities);
    const integrity = await hashPackageClosure(dirs.packagesDir, name, scope);
    entries.push({ name, version: "^1.0.0", integrity, capabilities, ...flags });
    marks.push(mark);
  }
  await writeManifest(dirs, { version: 1, packages: entries, ...(slots ? { slots } : {}) } as never);
  return marks;
}

async function errorOf(run: () => Promise<unknown>): Promise<ManifestError> {
  try {
    await run();
  } catch (error) {
    assert.ok(error instanceof ManifestError, String(error));
    return error;
  }
  return assert.fail("expected a ManifestError");
}

async function denied(run: () => Promise<unknown>, rule: string): Promise<ManifestError> {
  const error = await errorOf(run);
  assert.equal(error.code, "policy_denied", error.message);
  assert.equal(error.rule, rule);
  return error;
}

/** A `bun` stand-in that records each call and fails. */
async function recordingBun(where: Place): Promise<{ bun: string; calls: string }> {
  const bun = join(where.home, "fake-bun");
  const calls = join(where.home, "bun-calls");
  await writeFile(bun, `#!/bin/sh\necho "$@" >> ${JSON.stringify(calls)}\nexit 9\n`, { mode: 0o700 });
  return { bun, calls };
}

async function cli(
  argv: string[],
  where: Place,
  extra: { bun?: string; cwd?: string } = {},
): Promise<{ code: number; out: string; err: string }> {
  let out = "";
  let err = "";
  const sink = (add: (text: string) => void) =>
    new Writable({
      write(chunk, _encoding, done) {
        add(String(chunk));
        done();
      },
    });
  const code = await runManifestCommand(argv, {
    stdout: sink((text) => (out += text)),
    stderr: sink((text) => (err += text)),
    cwd: where.root,
    home: where.home,
    stdin: Readable.from([]),
    ...extra,
  });
  return { code, out, err };
}

const writePolicy = (home: string, policy: unknown) => writeFile(join(home, "policy.json"), JSON.stringify(policy));
const onlyAcme: PackagePolicy = { version: 1, allow: ["@acme/*"] };

describe("package policy file", () => {
  it("reads_the_user_policy_and_answers_undefined_without_one", async () => {
    const { home } = await place();
    assert.equal(await readPackagePolicy({ home }), undefined);
    const policy = { version: 1, allow: ["@acme/*", "plain", "@b/x/sub"], capabilityCeiling: ["models"], provenance: "require" };
    await writePolicy(home, policy);
    assert.deepEqual(await readPackagePolicy({ home }), policy as PackagePolicy);
  });

  it("invalid_policy_file_fails_with_policy_invalid", async () => {
    const bad: Record<string, string> = {
      "not JSON": "{",
      "unknown key": '{"version":1,"alow":["@acme/*"]}',
      "missing version": '{"allow":["@acme/*"]}',
      "empty allow": '{"version":1,"allow":[]}',
      "bare wildcard": '{"version":1,"deny":["*"]}',
      "nested wildcard": '{"version":1,"deny":["@acme/x/*"]}',
      "unknown capability": '{"version":1,"capabilityCeiling":["everything"]}',
      "unknown provenance": '{"version":1,"provenance":"maybe"}',
      "too large": `{"version":1,"allow":["${"a".repeat(64 * 1024)}"]}`,
    };
    for (const [label, text] of Object.entries(bad)) {
      const where = await place();
      await seed(where, "user", [{ name: "@acme/x" }]);
      await writeFile(join(where.home, "policy.json"), text);
      assert.equal((await errorOf(() => readPackagePolicy({ home: where.home }))).code, "policy_invalid", label);
      const result = await cli(["list"], where);
      assert.equal(result.code, 1, label);
      assert.match(result.err, /policy_invalid/, label);
    }
    const linked = await place();
    await symlink(join(linked.home, "gone.json"), join(linked.home, "policy.json"));
    assert.equal(
      (await errorOf(() => readPackagePolicy({ home: linked.home }))).code,
      "policy_invalid",
      "a dangling link is not 'no policy'",
    );
    const directory = await place();
    await mkdir(join(directory.home, "policy.json"));
    assert.equal((await errorOf(() => readPackagePolicy({ home: directory.home }))).code, "policy_invalid", "a directory");
  });

  it("a_policy_passed_in_code_is_validated_too", async () => {
    const where = await place();
    const [mark] = await seed(where, "user", [{ name: "@acme/x" }]);
    const policy = { version: 1, deny: ["@acme"], typo: true } as never;
    for (const run of [() => loadManifest({ ...where, policy }), () => verify({ ...where, policy }), () => list({ ...where, policy })]) {
      assert.equal((await errorOf(run)).code, "policy_invalid");
    }
    assert.ok(!existsSync(mark!));
  });

  it("a_broken_policy_file_still_lets_a_package_be_disabled", async () => {
    const where = await place();
    await seed(where, "project", [{ name: "@acme/x" }]);
    await writeFile(join(where.home, "policy.json"), "{");
    assert.equal((await cli(["enable", "@acme/x"], where)).code, 1);
    const result = await cli(["disable", "@acme/x"], where);
    assert.equal(result.code, 0, result.err);
  });
});

describe("package policy matching", () => {
  const refusedBy = async (policy: PackagePolicy, names: readonly string[]): Promise<Record<string, string | undefined>> => {
    const where = await place();
    const integrity = `sha512-${Buffer.alloc(64).toString("base64")}`;
    const packages = names.map((name) => ({ name, version: "^1.0.0", integrity, capabilities: [] }));
    await writeManifest(scopeDirs({ scope: "user", ...where }), { version: 1, packages });
    return Object.fromEntries((await list({ ...where, policy })).packages.map((entry) => [entry.name, entry.refusedBy]));
  };

  it("deny_wins_over_allow_wildcard", async () => {
    const policy: PackagePolicy = { version: 1, allow: ["@acme/*"], deny: ["@acme/bad"] };
    assert.deepEqual(await refusedBy(policy, ["@acme/good", "@acme/bad", "@acme/bad/sub"]), {
      "@acme/good": undefined,
      "@acme/bad": "deny",
      "@acme/bad/sub": "deny",
    });
    const where = await place();
    const [mark] = await seed(where, "user", [{ name: "@acme/bad" }]);
    await denied(() => loadManifest({ ...where, policy }), "deny");
    assert.ok(!existsSync(mark!));
  });

  it("a_scope_wildcard_does_not_match_a_longer_scope_and_a_subpath_rule_covers_only_itself", async () => {
    const names = ["@acme/x", "@acme/x/sub", "@acme/x/other", "@acme-evil/x", "acme", "@acme/xy"];
    assert.deepEqual(await refusedBy(onlyAcme, names), {
      "@acme/x": undefined,
      "@acme/x/sub": undefined,
      "@acme/x/other": undefined,
      "@acme-evil/x": "allow",
      acme: "allow",
      "@acme/xy": undefined,
    });
    assert.deepEqual(await refusedBy({ version: 1, allow: ["@acme/x/sub", "acme"] }, names), {
      "@acme/x": "allow",
      "@acme/x/sub": undefined,
      "@acme/x/other": "allow",
      "@acme-evil/x": "allow",
      acme: undefined,
      "@acme/xy": "allow",
    });
  });
});

describe("package policy at load", () => {
  it("project_package_outside_allow_list_is_refused_before_trust", async () => {
    const where = await place();
    const marks = await seed(where, "project", [{ name: "@acme/ok" }, { name: "@evil/x" }]);
    let asked = 0;
    const trustProject = () => {
      asked += 1;
      return true;
    };
    const error = await denied(() => loadManifest({ ...where, policy: onlyAcme, trustProject }), "allow");
    assert.equal(error.package, "@evil/x");
    assert.equal(error.scope, "project");
    assert.equal(asked, 0);
    for (const mark of marks) assert.ok(!existsSync(mark), mark);
    // The same project loads without a policy, so the policy is what stopped it.
    assert.equal((await loadManifest({ ...where, trustProject })).length, 2);
    for (const mark of marks) assert.ok(existsSync(mark), mark);
  });

  it("capability_over_ceiling_is_refused_at_load_and_install", async () => {
    const policy: PackagePolicy = { version: 1, capabilityCeiling: ["models"] };
    const where = await place();
    const [mark] = await seed(where, "user", [{ name: "@acme/x", capabilities: ["models", "credentials"] }]);
    const error = await denied(() => loadManifest({ ...where, policy }), "capabilityCeiling");
    assert.match(error.message, /credentials/);
    assert.ok(!existsSync(mark!));

    const source = join(where.home, "source");
    await writePackage(source, "@acme/x", join(where.home, "review.imported"), ["credentials"]);
    let reviewed = false;
    const options = { scope: "project", ...where, policy, review: () => void (reviewed = true) } as const;
    await denied(() => install(`file:${source}`, options), "capabilityCeiling");
    assert.equal(reviewed, false);
    const dirs = scopeDirs(options);
    assert.equal(await readManifest(dirs), undefined, "nothing was recorded");
    assert.ok(!existsSync(installedPackageDir(dirs.packagesDir, "@acme/x")), "the install was rolled back");
    // An empty ceiling allows no capability; a package that declares none still installs.
    await writePackage(source, "@acme/x", join(where.home, "review.imported"), []);
    assert.equal((await install(`file:${source}`, { ...options, policy: { version: 1, capabilityCeiling: [] } })).name, "@acme/x");
  });

  it("a_tree_that_is_another_package_must_pass_policy_under_its_own_name", async () => {
    const build = async (flags: Partial<Seed>, actual: string) => {
      const where = await place();
      const [mark] = await seed(where, "project", [{ name: "@acme/x", ...flags }]);
      const dirs = scopeDirs({ scope: "project", ...where });
      const path = join(installedPackageDir(dirs.packagesDir, "@acme/x"), "package.json");
      await writeFile(path, JSON.stringify({ ...JSON.parse(await readFile(path, "utf8")), name: actual }));
      const integrity = await hashPackageClosure(dirs.packagesDir, "@acme/x", "project");
      const manifest = (await readManifest(dirs))!;
      await writeManifest(dirs, { ...manifest, packages: [{ ...manifest.packages[0]!, integrity } as never] });
      return { where: { ...where, trustProject: () => true }, mark: mark! };
    };
    const { where, mark } = await build({}, "@evil/y");
    const error = await denied(() => loadManifest({ ...where, policy: onlyAcme }), "allow");
    assert.match(error.message, /@acme\/x \(project\).*installed under this name is @evil\/y/);
    await denied(() => configure("@acme/x", { greeting: "hi" }, { ...where, scope: "project", policy: onlyAcme }), "allow");
    assert.deepEqual(
      (await verify({ ...where, policy: onlyAcme }))[0]?.issues.map((issue) => issue.code),
      ["policy_denied"],
    );
    assert.ok(!existsSync(mark));

    const optional = await build({ optional: true }, "@evil/y");
    assert.equal((await loadManifest({ ...optional.where, policy: onlyAcme })).length, 1);
    assert.ok(!existsSync(optional.mark), "skipped, not imported");
    // A fork the policy allows too, and any redirect without a policy, still load.
    const fork = await build({}, "@acme/fork");
    await loadManifest({ ...fork.where, policy: onlyAcme });
    assert.ok(existsSync(fork.mark));
    await loadManifest(where);
    assert.ok(existsSync(mark));
  });

  it("optional_entry_outside_policy_is_skipped_with_note", async () => {
    const where = await place();
    const [mark] = await seed(where, "user", [{ name: "@evil/x", optional: true }, { name: "@acme/ok" }]);
    const provider: ModelProvider = {
      id: "mock",
      async *generate() {
        yield providerDone();
      },
    };
    const packages = await loadManifest({ ...where, policy: onlyAcme });
    const agent = await createAgent({
      model: { provider: "mock", model: "m" },
      packages: [...packages, providerPackage("test-provider", [provider])],
    });
    const view = agent.inspect();
    const status = Object.fromEntries(view.packages.map((entry) => [entry.name, entry.status]));
    assert.equal(status["@evil/x"], "skipped");
    assert.equal(status["@acme/ok"], "loaded");
    assert.match(JSON.stringify(view), /@evil\/x \(user\) is refused by the package policy/);
    assert.ok(!existsSync(mark!));
    await agent.dispose();
  });

  it("the_trust_request_leaves_out_refused_packages_and_their_slots", async () => {
    const where = await place();
    await seed(where, "user", [{ name: "@acme/store", capabilities: ["slot:store"] }], { store: "@acme/store" });
    await seed(where, "project", [{ name: "@evil/x", optional: true }, { name: "@acme/ok" }], { store: "@evil/x", loop: "@acme/ok" });
    let request: ManifestTrustRequest | undefined;
    const inputs = await loadManifest({
      ...where,
      policy: onlyAcme,
      trustProject: (asked) => {
        request = asked;
        return true;
      },
    });
    assert.deepEqual(
      request?.packages.map((entry) => entry.name),
      ["@acme/ok"],
    );
    assert.deepEqual(request?.slots, { loop: "@acme/ok" });
    // The hidden assignment does not take effect either: the user's store keeps its slot.
    const store = inputs.find((input) => typeof input === "object" && input.definition.name === "@acme/store");
    assert.deepEqual((store as { source?: { assigns?: readonly string[] } }).source?.assigns, ["store"]);
  });

  it("a_project_cannot_switch_a_disabled_user_package_outside_policy_back_on", async () => {
    const where = await place();
    const [mark] = await seed(where, "user", [{ name: "@evil/x", enabled: false }]);
    await writeManifest(scopeDirs({ scope: "project", ...where }), { version: 1, packages: [{ name: "@evil/x", enabled: true }] });
    let asked = 0;
    await denied(() => loadManifest({ ...where, policy: onlyAcme, trustProject: () => ++asked > 0 }), "allow");
    assert.equal(asked, 0);
    assert.deepEqual(await loadManifest({ ...where, policy: onlyAcme }), [], "disabled in user scope, project skipped");
    assert.ok(!existsSync(mark!));
  });

  it("a_skipped_project_outside_policy_does_not_stop_the_load", async () => {
    const where = await place();
    await seed(where, "user", [{ name: "@acme/ok" }]);
    const [mark] = await seed(where, "project", [{ name: "@evil/x" }]);
    assert.equal((await loadManifest({ ...where, policy: onlyAcme })).length, 1);
    assert.ok(!existsSync(mark!));
  });
});

describe("package policy at install, restore and update", () => {
  it("install_refuses_name_before_bun_add", async () => {
    const where = await place();
    const { bun, calls } = await recordingBun(where);
    const source = join(where.home, "source");
    await writePackage(source, "@evil/x", join(where.home, "x.imported"), []);
    const options = { scope: "project", ...where, bun, policy: onlyAcme } as const;
    for (const spec of ["@evil/x", "@evil/x/sub@^1.0.0", `file:${source}`]) {
      assert.equal(
        (await denied(() => install(spec, options), "allow")).package,
        spec.startsWith("file:") ? "@evil/x" : spec.split("@^")[0],
      );
    }
    const viaCli = await place();
    await writePolicy(viaCli.home, onlyAcme);
    const result = await cli(["add", "@evil/x", "--yes"], viaCli, { bun });
    assert.equal(result.code, 1);
    assert.match(result.err, /@evil\/x \(project\).*policy_denied/);
    assert.ok(!existsSync(calls), "bun never ran, not even bun pm pack or a rollback");
    assert.ok(!existsSync(join(where.root, ".prism", "packages", "package.json")), "no managed project was created");
  });

  it("restore_refuses_before_bun_and_the_cli_lists_every_entry", async () => {
    const where = await place();
    const { bun, calls } = await recordingBun(where);
    await seed(where, "project", [{ name: "@acme/ok" }, { name: "@evil/x" }]);
    assert.equal((await denied(() => restore({ scope: "project", ...where, bun, policy: onlyAcme }), "allow")).package, "@evil/x");
    await writePolicy(where.home, onlyAcme);
    const result = await cli(["install"], where, { bun });
    assert.equal(result.code, 1);
    assert.match(result.err, /FAIL {2}@acme\/ok .*policy_denied/);
    assert.match(result.err, /FAIL {2}@evil\/x .*policy_denied/);
    assert.ok(!existsSync(calls), "bun never ran");
    // A disabled entry cannot load, so it does not stop the others.
    await seed(where, "project", [{ name: "@acme/ok" }, { name: "@evil/x", enabled: false }]);
    await assert.rejects(restore({ scope: "project", ...where, bun, policy: onlyAcme }), { code: "install_failed" });
    assert.ok(existsSync(calls));
  });

  it("update_refuses_the_name_before_staging_and_new_capabilities_before_review", async () => {
    const where = await place();
    const { bun, calls } = await recordingBun(where);
    await seed(where, "project", [{ name: "@evil/x" }]);
    const review = () => assert.fail("review must not be asked");
    await denied(() => update("@evil/x", { scope: "project", ...where, bun, policy: onlyAcme, review }), "allow");
    assert.ok(!existsSync(calls));

    const other = await place();
    const source = join(other.home, "source");
    await writePackage(source, "@acme/x", join(other.home, "x.imported"), ["models"]);
    const options = { scope: "project", ...other } as const;
    const entry = await install(`file:${source}`, options);
    await writePackage(source, "@acme/x", join(other.home, "x.imported"), ["models", "credentials"], "1.1.0");
    const policy: PackagePolicy = { version: 1, capabilityCeiling: ["models"] };
    await denied(() => update("@acme/x", { ...options, packFrom: source, policy, review }), "capabilityCeiling");
    assert.deepEqual((await readManifest(scopeDirs(options)))?.packages, [entry]);
    assert.equal((await verify(other))[0]?.ok, true, "the live tree is untouched");
  });
});

describe("package policy in maintenance commands", () => {
  it("configure_and_enable_refuse_without_importing", async () => {
    const where = await place();
    const [mark] = await seed(where, "project", [{ name: "@evil/x", enabled: false }]);
    const options = { scope: "project", ...where, policy: onlyAcme } as const;
    let asked = 0;
    await denied(() => configure("@evil/x", { greeting: "hi" }, { ...options, trustProject: () => ++asked > 0 }), "allow");
    assert.equal(asked, 0);
    await denied(() => setEnabled("@evil/x", true, options), "allow");
    await setEnabled("@evil/x", false, options);
    assert.equal((await readManifest(scopeDirs(options)))?.packages[0]?.enabled, false);
    assert.ok(!existsSync(mark!));

    await writePolicy(where.home, onlyAcme);
    for (const argv of [
      ["enable", "@evil/x"],
      ["config", "@evil/x", "greeting=hi", "--trust-project"],
    ]) {
      const result = await cli(argv, where);
      assert.equal(result.code, 1, argv[0]);
      assert.match(result.err, /policy_denied/, argv[0]);
    }
    assert.ok(!existsSync(mark!));
  });

  it("verify_and_doctor_report_refused_entries_without_importing_them", async () => {
    const where = await place();
    const marks = await seed(where, "user", [{ name: "@evil/x" }]);
    marks.push(...(await seed(where, "project", [{ name: "@evil/y" }])));
    await writePolicy(where.home, onlyAcme);
    const results = await verify({ ...where, trustProject: () => true, policy: onlyAcme });
    for (const result of results) {
      assert.deepEqual(
        result.issues.map((issue) => issue.code),
        ["policy_denied"],
      );
      assert.equal(result.configChecked, false);
    }
    const report = await doctor({ ...where, trustProject: () => true, policy: onlyAcme });
    assert.equal(report.checks.filter((check) => check.id === "manifest" && check.status === "fail").length, 2);

    const verified = await cli(["verify", "--trust-project"], where);
    assert.equal(verified.code, 1);
    assert.match(verified.out, /policy_denied: Package @evil\/y \(project\)/);
    const diagnosed = await cli(["doctor", "--trust-project"], where);
    assert.equal(diagnosed.code, 1);
    assert.match(diagnosed.out, /fail manifest .*@evil\/x \[user\]: policy_denied/);
    const listed = await cli(["list"], where);
    assert.equal(listed.code, 0, listed.err);
    assert.match(listed.out, /@evil\/x \^1\.0\.0 \[user\] enabled, outside policy \(allow\)/);
    for (const mark of marks) assert.ok(!existsSync(mark), mark);
  });

  it("doctor_with_an_unreadable_policy_fails_the_manifest_check_and_imports_nothing", async () => {
    const where = await place();
    const [mark] = await seed(where, "user", [{ name: "@acme/x" }]);
    await writeFile(join(where.home, "policy.json"), "{");
    const result = await cli(["doctor", "--json"], where);
    assert.equal(result.code, 1);
    const { checks } = JSON.parse(result.out) as { checks: { id: string; status: string; detail: string }[] };
    assert.match(checks.find((check) => check.id === "manifest")?.detail ?? "", /policy\.json\) is not valid JSON/);
    assert.ok(checks.some((check) => check.id === "bun" && check.status === "ok"));
    assert.ok(!existsSync(mark!));
  });

  it("policy_flag_inside_project_is_refused", async () => {
    const where = await place();
    await seed(where, "user", [{ name: "@evil/x" }]);
    await writePolicy(where.home, onlyAcme);
    const open = JSON.stringify({ version: 1 });
    await writeFile(join(where.root, "policy.json"), open);
    await writeFile(join(where.root, "..policy.json"), open);
    await symlink(join(where.root, "policy.json"), join(where.home, "link-into-project.json"));
    await writeFile(join(where.home, "other.json"), open);
    await symlink(join(where.home, "other.json"), join(where.root, "link-out.json"));
    for (const path of ["policy.json", "..policy.json", "./", "link-out.json", join(where.home, "link-into-project.json")]) {
      const result = await cli(["verify", "--policy", path], where);
      assert.equal(result.code, 1, path);
      assert.match(result.err, /outside the project directory.*policy_invalid/, path);
    }
    // Outside the project it replaces the user's file; a missing one is an error, not "no policy".
    const replaced = await cli(["verify", "--policy", join(where.home, "other.json")], where);
    assert.equal(replaced.code, 0, replaced.err);
    assert.equal((await cli(["verify", "--policy", join(where.home, "missing.json")], where)).code, 1);
    assert.equal((await cli(["remove", "@evil/x", "--policy", "x"], where)).code, 2, "commands without a policy refuse the flag");
  });

  it("the_prism_binary_applies_the_user_policy", async () => {
    const where = await place();
    const [mark] = await seed(where, "user", [{ name: "@evil/x" }]);
    await writePolicy(where.home, onlyAcme);
    const child = spawnSync(process.execPath, [resolve("src/cli.ts"), "verify"], {
      encoding: "utf8",
      cwd: where.root,
      env: { ...process.env, PRISM_HOME: where.home },
    });
    assert.equal(child.status, 1);
    assert.match(child.stdout, /policy_denied/);
    assert.ok(!existsSync(mark!));
  });
});
