import { test } from "bun:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { runManifestCommand } from "../src/cli-manifest.ts";
import { DEFAULT_RUN_LIMITS } from "../src/run-limits.ts";
import { deployDockerSkipReason } from "./deploy-docker.mjs";

const ROOT = join(import.meta.dirname, "..");
const dockerSkip = deployDockerSkipReason();
if (dockerSkip) console.info(`Deployment image smoke test skipped (${dockerSkip}).`);

async function withScaffold(shape, check) {
  const dir = mkdtempSync(join(tmpdir(), `prism-deploy-${shape}-`));
  try {
    const stderr = new PassThrough();
    let errors = "";
    stderr.on("data", (chunk) => (errors += chunk.toString()));
    const code = await runManifestCommand(["new", "host", shape, "deploy-test", "--dir", dir, "--no-install", "--deploy"], {
      cwd: dir,
      stdout: new PassThrough(),
      stderr,
    });
    assert.equal(code, 0, errors);
    await check(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function recipe(dir, file) {
  const contents = readFileSync(join(dir, file), "utf8");
  assert.equal(contents, readFileSync(join(ROOT, "examples/deploy", file), "utf8"), `${file} recipe drifted`);
  return contents;
}

test("dockerfile_copy_sources_exist_in_a_scaffolded_server", () =>
  withScaffold("server", (dir) => {
    // A normal scaffold writes the lock during dependency installation. This fixture uses --no-install.
    writeFileSync(join(dir, "bun.lock"), "");
    const dockerfile = recipe(dir, "Dockerfile");
    recipe(dir, ".dockerignore");
    const copies = [...dockerfile.matchAll(/^COPY (?:--\S+ )*(.+) \S+$/gm)];
    assert.ok(copies.length > 0);
    for (const [, sources] of copies) {
      for (const source of sources.split(/\s+/)) {
        assert.ok(existsSync(join(dir, source)), `Dockerfile source missing: ${source}`);
      }
    }
    assert.match(dockerfile, /^USER bun$/m);
    assert.match(dockerfile, /bun install --frozen-lockfile --ignore-scripts --production/);
    assert.match(dockerfile, /^HEALTHCHECK .*\/healthz/m);
  }));

test("worker_unit_has_restart_and_sigterm", () =>
  withScaffold("worker", (dir) => {
    const unit = recipe(dir, "prism-worker.service");
    const sections = new Map();
    let section;
    for (const line of unit.trim().split(/\r?\n/).filter(Boolean)) {
      const header = /^\[([^\]]+)\]$/.exec(line);
      if (header) {
        section = new Map();
        sections.set(header[1], section);
      } else {
        const setting = /^([A-Za-z][A-Za-z0-9]*)=(.+)$/.exec(line);
        assert.ok(section && setting, `Invalid unit line: ${line}`);
        section.set(setting[1], setting[2]);
      }
    }
    const service = sections.get("Service");
    assert.equal(service.get("Restart"), "on-failure");
    assert.equal(service.get("KillSignal"), "SIGTERM");
    assert.equal(service.get("EnvironmentFile"), "/etc/prism-worker.env");
    assert.equal(service.get("ExecStart"), "/usr/bin/bun src/main.ts");
    assert.ok(Number(/^(\d+)min$/.exec(service.get("TimeoutStopSec"))?.[1]) * 60_000 > DEFAULT_RUN_LIMITS.maxWallTimeMs);
    assert.ok(existsSync(join(dir, "Dockerfile")));
    assert.ok(!existsSync(join(dir, "compose.yaml")));
  }));

test("compose_names_only_existing_files", () =>
  withScaffold("server", (dir) => {
    const compose = Bun.YAML.parse(recipe(dir, "compose.yaml"));
    const { host, postgres } = compose.services;
    assert.equal(host.build.target, "server");
    assert.ok(existsSync(join(dir, host.build.context, "Dockerfile")));
    for (const service of [host, postgres]) {
      assert.equal(statSync(join(dir, service.env_file)).mode & 0o777, 0o600);
    }
    assert.match(readFileSync(join(dir, ".gitignore"), "utf8"), /^\.env\.\*$/m);
    assert.equal(host.volumes[0].read_only, true);
    assert.ok(existsSync(join(dir, host.volumes[0].source)));
    assert.equal(postgres.image, "postgres:17");
    assert.ok(Object.hasOwn(compose.volumes, postgres.volumes[0].split(":")[0]));
    assert.ok(!existsSync(join(dir, "prism-worker.service")));
  }));

test("cli_scaffold_gets_only_the_container_recipe", () =>
  withScaffold("cli", (dir) => {
    recipe(dir, "Dockerfile");
    assert.ok(!existsSync(join(dir, "compose.yaml")));
    assert.ok(!existsSync(join(dir, "prism-worker.service")));
  }));

function run(cmd, cwd, timeout = 30_000) {
  const result = Bun.spawnSync({ cmd, cwd, timeout });
  assert.equal(result.exitCode, 0, result.stdout.toString() + result.stderr.toString());
  return result.stdout.toString().trim();
}

test.skipIf(Boolean(dockerSkip))(
  "deploy_image_builds_and_answers_healthz",
  async () => {
    await withScaffold("server", async (dir) => {
      // Install tarballs from this checkout so the smoke test also works before publication.
      const packs = join(dir, "src", "packs");
      mkdirSync(packs);
      const manifestPath = join(dir, "package.json");
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
      manifest.overrides = {};
      for (const path of [".", "packages/hosts", "packages/extensions"]) {
        const cwd = join(ROOT, path);
        const { name, version } = JSON.parse(readFileSync(join(cwd, "package.json"), "utf8"));
        run([process.execPath, "pm", "pack", "--destination", packs], cwd);
        const file = `${name.slice(1).replace("/", "-")}-${version}.tgz`;
        const specifier = `file:./src/packs/${file}`;
        manifest.dependencies[name] = specifier;
        manifest.overrides[name] = specifier;
      }
      assert.equal(readdirSync(packs).length, 3);
      writeFileSync(manifestPath, JSON.stringify(manifest));
      run([process.execPath, "install", "--ignore-scripts"], dir, 90_000);

      const name = `prism-deploy-${randomUUID()}`;
      const docker = (...args) => run(["docker", ...args], dir);
      try {
        run(["docker", "build", "--target", "server", "-t", name, "."], dir, 240_000);
        docker(
          "run",
          "--detach",
          "--name",
          name,
          "--env",
          "PRISM_HOST_TOKEN=local-smoke-token",
          "--mount",
          `type=bind,source=${join(dir, "host.json")},target=/app/host.json,readonly`,
          name,
        );
        const deadline = Date.now() + 40_000;
        while (Date.now() < deadline) {
          const state = JSON.parse(docker("inspect", "--format", "{{json .State}}", name));
          if (!state.Running) break;
          const probe = Bun.spawnSync({
            cmd: ["docker", "exec", name, "bun", "-e", "process.exit((await fetch('http://127.0.0.1:8787/healthz')).ok ? 0 : 1)"],
            cwd: dir,
            timeout: 3_000,
          });
          if (probe.exitCode === 0) return;
          await Bun.sleep(1000);
        }
        const logs = Bun.spawnSync({ cmd: ["docker", "logs", name], cwd: dir, timeout: 10_000 });
        assert.fail(`The image did not pass /healthz.\n${logs.stdout}${logs.stderr}`);
      } finally {
        Bun.spawnSync({ cmd: ["docker", "rm", "--force", name], cwd: dir, timeout: 10_000 });
        Bun.spawnSync({ cmd: ["docker", "image", "rm", name], cwd: dir, timeout: 10_000 });
      }
    });
  },
  420_000,
);
