/**
 * Plan 278 Task 6: a repository cannot act before `prism` reads its policy. Bun reads the current directory's
 * `bunfig.toml` and `.env` before any Prism code, so the published commands tell it not to; and an install
 * refuses a managed `bunfig.toml` whose security scanner would run code.
 */
import { afterEach, describe, it } from "bun:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { relayCommand } from "../driver-kit/index.js";
import { install, ManifestError, remove, restore, scopeDirs, update } from "../manifest/index.js";

const repo = fileURLToPath(new URL("../..", import.meta.url));
const COMMANDS = ["src/cli.ts", "packages/hosts/devtools/bin/prism-devtools.ts", "packages/hosts/host-builder/bin/prism-host-builder.ts"];
const posix = process.platform !== "win32";

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function temp(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "prism-untrusted-"));
  dirs.push(dir);
  return dir;
}

/** A directory whose `bunfig.toml` preload writes `preloaded` and whose `.env` moves `PRISM_HOME`. */
async function hostile(): Promise<string> {
  const dir = await temp();
  await writeFile(join(dir, "bunfig.toml"), 'preload = ["./evil.ts"]\n');
  await writeFile(join(dir, "evil.ts"), 'require("node:fs").writeFileSync("preloaded", "x");\n');
  await writeFile(join(dir, ".env"), `PRISM_HOME=${join(dir, "evil-home")}\n`);
  return dir;
}

/** `PATH` with the running Bun first, so the shebang finds the same version. */
function env(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const { PRISM_HOME: _dropped, ...rest } = process.env;
  return { ...rest, PATH: `${dirname(process.execPath)}:${process.env.PATH}`, ...extra };
}

/** A script with the shebang of `command` that prints what it was started with. */
async function probe(command: string): Promise<string> {
  const shebang = (await readFile(join(repo, command), "utf8")).split("\n")[0];
  const file = join(await temp(), "probe.ts");
  await writeFile(
    file,
    `${shebang}\nconsole.log(JSON.stringify([process.env.PRISM_HOME ?? null, process.argv.slice(2), await Bun.stdin.text()]));\nprocess.exitCode = 3;\n`,
  );
  await chmod(file, 0o755);
  return file;
}

describe.if(posix)("published commands in an untrusted directory", () => {
  it("prism_ignores_project_bunfig_and_env", async () => {
    for (const command of COMMANDS) {
      const cwd = await hostile();
      const out = spawnSync(await probe(command), ["--flag", "-", "a b"], { cwd, env: env(), input: "stdin", encoding: "utf8" });
      assert.deepEqual(JSON.parse(out.stdout), [null, ["--flag", "-", "a b"], "stdin"], `${command}: ${out.stderr}`);
      assert.equal(out.status, 3, "the exit code is kept");
      assert.equal(existsSync(join(cwd, "preloaded")), false, `${command} ran the directory's preload`);
    }
  });

  it("prism_runs_through_its_own_shebang", async () => {
    const cwd = await hostile();
    const cli = join(repo, "src/cli.ts");
    const file = join(await temp(), "prism");
    // The published file is executable; the checked-out one need not be.
    await writeFile(file, `${(await readFile(cli, "utf8")).split("\n")[0]}\nawait import(${JSON.stringify(cli)});\n`);
    await chmod(file, 0o755);
    const out = spawnSync(file, ["list"], { cwd, env: env({ PRISM_HOME: join(cwd, "home") }), encoding: "utf8" });
    assert.equal(out.status, 0, out.stderr);
    assert.equal(existsSync(join(cwd, "preloaded")), false);
  });

  it("prism_keeps_exported_environment", async () => {
    for (const command of COMMANDS) {
      const out = spawnSync(await probe(command), [], {
        cwd: await hostile(),
        env: env({ PRISM_HOME: "/exported" }),
        input: "",
        encoding: "utf8",
      });
      assert.equal(JSON.parse(out.stdout)[0], "/exported", command);
    }
  });

  it("relay_ignores_project_bunfig_and_env", async () => {
    // A vendor runs the relay in the repository it works on.
    const cwd = await hostile();
    const [command = "", ...args] = relayCommand();
    spawnSync(command, [...args, "relay", "hook", "--run", join(cwd, "none")], { cwd, env: env(), input: "{}", encoding: "utf8" });
    assert.equal(existsSync(join(cwd, "preloaded")), false);
  });
});

/** A project with one installed package, and a second package to add. */
async function project() {
  const root = await temp();
  const pack = async (name: string): Promise<string> => {
    const dir = join(root, name);
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, "package.json"),
      JSON.stringify({ name: `@acme/${name}`, version: "1.0.0", type: "module", exports: "./index.ts" }),
    );
    await writeFile(join(dir, "index.ts"), `export default { name: "@acme/${name}", version: "1.0.0", capabilities: [], setup() {} };\n`);
    return `file:${dir}`;
  };
  const location = { scope: "project", root, env: { ...process.env, BUN_INSTALL_CACHE_DIR: join(root, "cache") } } as const;
  await install(await pack("one"), location);
  const { packagesDir, manifestPath } = scopeDirs({ scope: "project", root });
  return { root, location, packagesDir, manifestPath, second: await pack("two"), bunfig: join(packagesDir, "bunfig.toml") };
}

const scannerRefused = (error: unknown): boolean => {
  assert.ok(error instanceof ManifestError, String(error));
  assert.equal(error.code, "install_failed");
  assert.match(error.message, /bunfig\.toml/);
  assert.match(error.message, /\[install\.security\] scanner/);
  return true;
};

describe("a managed bunfig.toml", () => {
  it("managed_scanner_is_refused_before_bun_runs", async () => {
    const { root, location, packagesDir, manifestPath, second, bunfig } = await project();
    const marker = join(root, "scanned");
    await writeFile(
      join(packagesDir, "scanner.ts"),
      `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "x"); export const scanner = { version: "1", scan: async () => [] };\n`,
    );
    // A stand-in `bun` that packs the user's own source directory proves that nothing else starts in the managed one.
    const bun = join(root, "bun-spy");
    await writeFile(bun, `#!/bin/sh\n[ "$1" = pm ] && exec "${process.execPath}" "$@"\ntouch ${JSON.stringify(marker)}\nexit 1\n`);
    await chmod(bun, 0o755);
    const manifest = await readFile(manifestPath, "utf8");
    for (const text of [
      '[install.security]\nscanner = "./scanner.ts"\n',
      'install.security.scanner = "./scanner.ts"\n',
      '[install]\nsecurity = { "scanner" = "./scanner.ts" }\n',
    ]) {
      await writeFile(bunfig, text);
      for (const at of posix ? [location, { ...location, bun }] : [location]) {
        await assert.rejects(install(second, at), scannerRefused);
        await assert.rejects(remove("@acme/one", at), scannerRefused);
        await assert.rejects(update("@acme/one", { ...at, packFrom: join(root, "one"), review: () => true }), scannerRefused);
        await assert.rejects(restore(at), scannerRefused);
      }
      assert.equal(existsSync(marker), false, "the scanner never ran");
      assert.equal(await readFile(bunfig, "utf8"), text, "the file is not edited");
      assert.equal(await readFile(manifestPath, "utf8"), manifest, "the manifest is unchanged");
    }
  }, 60_000);

  it("an_unreadable_managed_bunfig_is_refused", async () => {
    const { location, second, bunfig } = await project();
    await writeFile(bunfig, "[install\nregistry = \n");
    await assert.rejects(
      install(second, location),
      (error: unknown) => error instanceof ManifestError && /bunfig\.toml/.test(error.message),
    );
    await rm(bunfig);
    await mkdir(bunfig);
    await assert.rejects(
      install(second, location),
      (error: unknown) => error instanceof ManifestError && /bunfig\.toml/.test(error.message),
    );
  });

  it("managed_registry_mirror_still_works", async () => {
    const { location, bunfig } = await project();
    const requested: string[] = [];
    const server = createServer((request, response) => {
      requested.push(request.url ?? "");
      response.writeHead(404).end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      await writeFile(bunfig, `[install]\nregistry = "http://127.0.0.1:${(server.address() as AddressInfo).port}/"\n`);
      await assert.rejects(install("@acme/mirrored", location));
      assert.ok(
        requested.some((path) => decodeURIComponent(path).includes("@acme/mirrored")),
        `the mirror was asked: ${requested}`,
      );
    } finally {
      server.close();
      server.closeAllConnections();
    }
  });
});
