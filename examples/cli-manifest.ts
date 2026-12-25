import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// The `prism` bin: list, add a local package with --yes, and list again, asserting each step.
// The kernel's bin runs the package-manifest commands (`add`, `list`, `remove`, `enable`, `disable`,
// `config`, `slot`, `verify`, `new package`) and the vendor `relay`. This demo runs the
// real bin from source under Bun, one `bun` child per command, against a temporary `PRISM_HOME` and
// project root: `list --json` starts empty, `add file:<dir> --yes` records a local package, and
// `list --json` then shows it. Network-free: the package is a directory the demo writes.
const repo = join(dirname(fileURLToPath(import.meta.url)), "..");
const cli = join(repo, "src", "cli.ts");

interface Listed {
  readonly packages: readonly { readonly name: string; readonly version: string; readonly scope: string; readonly enabled: boolean }[];
}

function prism(args: readonly string[], cwd: string, home: string): string {
  const out = spawnSync("bun", [cli, ...args], { cwd, env: { ...process.env, PRISM_HOME: home }, encoding: "utf8", timeout: 60_000 });
  if (out.status !== 0) throw new Error(`prism ${args.join(" ")} exited ${out.status}\n${out.stderr}`);
  return out.stdout;
}

/** A local package: plain `package.json` plus a default export the installer reviews. */
function writePackage(dir: string): void {
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ name: "@acme/greeter", version: "1.0.0", type: "module", exports: { ".": "./src/index.ts" } }, null, 2),
  );
  writeFileSync(
    join(dir, "src", "index.ts"),
    `export default {
  name: "@acme/greeter",
  version: "1.0.0",
  description: "A local package for the cli-manifest demo.",
  requires: { api: 3 },
  capabilities: ["host-ui"],
  setup() {},
};
`,
  );
}

export function demo() {
  const base = mkdtempSync(join(tmpdir(), "prism-cli-manifest-demo-"));
  try {
    const root = join(base, "project");
    const home = join(base, "home");
    const pkg = join(base, "greeter");
    mkdirSync(root);
    mkdirSync(home);
    writePackage(pkg);

    const before = JSON.parse(prism(["list", "--json"], root, home)) as Listed;
    assert.deepEqual(before.packages, [], "a fresh project lists no packages");

    // `--yes` accepts the review prompt; without a terminal, `prism add` refuses instead of hanging.
    const added = prism(["add", `file:${pkg}`, "--yes"], root, home);
    assert.match(added, /declares capabilities: host-ui/, "add prints the reviewed capabilities");
    assert.match(added, /Added @acme\/greeter/, "add records the package");

    const after = JSON.parse(prism(["list", "--json"], root, home)) as Listed;
    assert.equal(after.packages.length, 1, "list shows the added package");
    const [entry] = after.packages;
    assert.equal(entry?.name, "@acme/greeter");
    assert.equal(entry?.scope, "project");
    assert.equal(entry?.enabled, true);

    return { before: before.packages.length, added: entry?.name, scope: entry?.scope, enabled: entry?.enabled };
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}

// Runnable end-to-end demo: `bun examples/cli-manifest.ts`. Throws (non-zero exit) on any failed check.
export async function main() {
  console.log(JSON.stringify(demo()));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  await main();
}
