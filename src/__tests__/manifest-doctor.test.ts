import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import { createAgent } from "../agents.js";
import { runManifestCommand } from "../cli-manifest.js";
import type { CredentialResolver, SessionStore } from "../contracts.js";
import { configure, doctor, install, scopeDirs, writeManifest } from "../manifest/index.js";
import { createMockProvider } from "../mock-provider.js";
import { definePackage } from "../packages/define.js";
import { providerPackage } from "../provider-kit/package.js";
import { createMemorySessionStore } from "../session-stores.js";
import { KERNEL_API_LEVEL, KERNEL_VERSION } from "../version.js";

async function tmp(label: string): Promise<string> {
  return mkdtemp(join(tmpdir(), `prism-doctor-${label}-`));
}

function sink(): { stream: Writable; text: () => string } {
  let text = "";
  const stream = new Writable({
    write(chunk, _enc, done) {
      text += chunk.toString();
      done();
    },
  });
  return { stream, text: () => text };
}

async function writeFixturePackage(
  dir: string,
  options: {
    readonly name: string;
    readonly version?: string;
    readonly peerRange?: string;
    readonly api?: number;
    readonly body?: string;
    readonly configSchema?: Record<string, unknown>;
  },
): Promise<string> {
  await mkdir(join(dir, "src"), { recursive: true });
  const version = options.version ?? "1.0.0";
  await writeFile(
    join(dir, "package.json"),
    JSON.stringify({
      name: options.name,
      version,
      type: "module",
      exports: { ".": "./src/index.ts" },
      ...(options.peerRange !== undefined ? { peerDependencies: { "@arnilo/prism": options.peerRange } } : {}),
    }),
  );
  const configField = options.configSchema ? `config: ${JSON.stringify(options.configSchema)},` : "";
  const source =
    options.body ??
    `export default {
  name: ${JSON.stringify(options.name)},
  version: ${JSON.stringify(version)},
  requires: { api: ${options.api ?? KERNEL_API_LEVEL} },
  capabilities: [],
  ${configField}
  setup() {},
};\n`;
  await writeFile(join(dir, "src", "index.ts"), source);
  return dir;
}

function mockProviderPkg() {
  return providerPackage("test-mock", [createMockProvider([{ type: "done" }], { id: "mock" })], "Test mock provider");
}

describe("manifest doctor", () => {
  it("doctor_reports_peer_range_mismatch", async () => {
    const root = await tmp("peer-root");
    const home = await tmp("peer-home");
    try {
      // Host node_modules/@arnilo package whose peer range excludes the current kernel.
      const pkgDir = join(root, "node_modules", "@arnilo", "prism-tools");
      await mkdir(pkgDir, { recursive: true });
      await writeFile(
        join(pkgDir, "package.json"),
        JSON.stringify({
          name: "@arnilo/prism-tools",
          version: "99.0.0",
          peerDependencies: { "@arnilo/prism": "^99.0.0" },
        }),
      );

      // Installed user package declaring an unsupported requires.api level.
      const badApiSrc = await writeFixturePackage(await tmp("bad-api-pkg"), {
        name: "@acme/bad-api",
        version: "1.0.0",
        api: KERNEL_API_LEVEL + 10,
      });
      await install(`file:${badApiSrc}`, { scope: "user", home });

      const report = await doctor({ root, home });
      const versionChecks = report.checks.filter((check) => check.id === "versions");
      assert.ok(versionChecks.length >= 2, JSON.stringify(versionChecks));
      const peerFail = versionChecks.find((check) => check.detail.includes("@arnilo/prism-tools"));
      assert.ok(peerFail, JSON.stringify(versionChecks));
      assert.equal(peerFail.status, "fail");
      assert.match(peerFail.detail, /99\.0\.0/);
      assert.match(peerFail.detail, /\^99\.0\.0/);
      assert.ok(peerFail.detail.includes(KERNEL_VERSION));

      const apiFail = versionChecks.find((check) => check.detail.includes("@acme/bad-api"));
      assert.ok(apiFail, JSON.stringify(versionChecks));
      assert.equal(apiFail.status, "fail");
      assert.match(apiFail.detail, /targets kernel API/);
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(home, { recursive: true, force: true });
    }
  });

  it("doctor_reports_unset_env_ref_without_value", async () => {
    const root = await tmp("cred-root");
    const home = await tmp("cred-home");
    try {
      const pkgSrc = await writeFixturePackage(await tmp("cred-pkg"), {
        name: "@acme/web",
        configSchema: {
          type: "object",
          additionalProperties: false,
          properties: {
            apiKey: { type: "string", "x-prism-secret": true },
            keyringToken: { type: "string", "x-prism-secret": true },
          },
        },
      });
      await install(`file:${pkgSrc}`, { scope: "user", home });
      await configure("@acme/web", { apiKey: "env:DOCTOR_MISSING_KEY", keyringToken: "keyring:doctor-token" }, { scope: "user", home });

      // Without keyring resolver: env is unset -> warn; keyring -> warn "keyring ref not checked without resolver"
      const report = await doctor({ root, home, env: {} });
      const credChecks = report.checks.filter((check) => check.id === "credentials");
      assert.equal(credChecks.length, 2, JSON.stringify(credChecks));
      const envCheck = credChecks.find((check) => check.detail.includes("env:DOCTOR_MISSING_KEY"));
      assert.ok(envCheck);
      assert.equal(envCheck.status, "warn");
      assert.match(envCheck.detail, /@acme\/web apiKey/);
      assert.match(envCheck.detail, /is not set/);

      const keyringWarn = credChecks.find((check) => check.detail.includes("keyring:doctor-token"));
      assert.ok(keyringWarn);
      assert.equal(keyringWarn.status, "warn");
      assert.match(keyringWarn.detail, /keyring ref not checked without resolver/);

      // With env set and keyring resolver present -> ok, and neither secret value appears in the report.
      const envSecret = "sk-env-secret-value-never-leak-98765";
      const keyringSecret = "kr-secret-value-never-leak-54321";
      const resolver: CredentialResolver = {
        resolve(ref) {
          return ref === "keyring:doctor-token" ? { type: "api_key", value: keyringSecret } : undefined;
        },
      };
      const okReport = await doctor({
        root,
        home,
        env: { DOCTOR_MISSING_KEY: envSecret },
        credentials: resolver,
      });
      const okCred = okReport.checks.find((check) => check.id === "credentials");
      assert.ok(okCred);
      assert.equal(okCred.status, "ok");
      const serialized = JSON.stringify(okReport);
      assert.equal(serialized.includes(envSecret), false);
      assert.equal(serialized.includes(keyringSecret), false);
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(home, { recursive: true, force: true });
    }
  });

  it("doctor_store_check_opens_and_deletes", async () => {
    const root = await tmp("store-del-root");
    const home = await tmp("store-del-home");
    const memory = createMemorySessionStore();
    const deleted: string[] = [];
    const trackedStore: SessionStore = {
      append: (entry) => memory.append(entry),
      list: (sessionId) => memory.list(sessionId),
      listSessions: (query) => memory.listSessions!(query),
      async deleteSession(sessionId, ownership) {
        deleted.push(sessionId);
        // Empty sessions return false from memory.deleteSession -> triggers SessionNotFoundError in agent.sessions.delete.
        return memory.deleteSession!(sessionId, ownership);
      },
    };
    const agent = await createAgent({
      model: { provider: "mock", model: "doctor" },
      packages: [mockProviderPkg()],
      slots: { store: trackedStore },
    });
    try {
      const report = await doctor({ root, home, agent });
      const storeCheck = report.checks.find((check) => check.id === "store");
      assert.ok(storeCheck);
      assert.equal(storeCheck.status, "ok", storeCheck.detail);
      assert.equal(deleted.length, 1);
      assert.match(deleted[0]!, /^prism-doctor-/);
    } finally {
      await agent.dispose();
      await rm(root, { recursive: true, force: true });
      await rm(home, { recursive: true, force: true });
    }
  });

  it("doctor_store_without_delete_warns", async () => {
    const root = await tmp("store-nodel-root");
    const home = await tmp("store-nodel-home");
    const memory = createMemorySessionStore();
    let listCalls = 0;
    const readOnlyCleanupStore: SessionStore = {
      append: (entry) => memory.append(entry),
      list: (sessionId) => memory.list(sessionId),
      async listSessions(query) {
        listCalls += 1;
        return memory.listSessions!(query);
      },
      // No deleteSession method
    };
    const agent = await createAgent({
      model: { provider: "mock", model: "doctor" },
      packages: [mockProviderPkg()],
      slots: { store: readOnlyCleanupStore },
    });
    try {
      const report = await doctor({ root, home, agent });
      const storeCheck = report.checks.find((check) => check.id === "store");
      assert.ok(storeCheck);
      assert.equal(storeCheck.status, "warn");
      assert.match(storeCheck.detail, /store opens; cleanup not supported/);
      assert.equal(listCalls, 1);
    } finally {
      await agent.dispose();
      await rm(root, { recursive: true, force: true });
      await rm(home, { recursive: true, force: true });
    }
  });

  it("doctor_keeps_going_after_a_failed_check", async () => {
    const root = await tmp("continue-root");
    const home = await tmp("continue-home");
    const agent = await createAgent({
      model: { provider: "mock", model: "doctor" },
      packages: [mockProviderPkg()],
    });
    try {
      // Trigger failures in bun, versions, and manifest simultaneously.
      const pkgDir = join(root, "node_modules", "@arnilo", "prism-extensions");
      await mkdir(pkgDir, { recursive: true });
      await writeFile(
        join(pkgDir, "package.json"),
        JSON.stringify({ name: "@arnilo/prism-extensions", version: "9.0.0", peerDependencies: { "@arnilo/prism": "^9.0.0" } }),
      );
      await writeManifest(scopeDirs({ scope: "project", root, home }), {
        version: 1,
        packages: [
          {
            name: "@acme/missing-pkg",
            version: "^1.0.0",
            integrity: `sha512-${"A".repeat(86)}==`,
            capabilities: [],
          },
        ],
      });

      const report = await doctor({ root, home, agent, bunVersion: "1.0.0" });
      const ids = new Set(report.checks.map((check) => check.id));
      for (const expected of ["bun", "versions", "manifest", "credentials", "store", "agent"] as const) {
        assert.ok(ids.has(expected), `missing check "${expected}" in ${JSON.stringify(report.checks)}`);
      }
      assert.equal(report.checks.find((check) => check.id === "bun")?.status, "fail");
      assert.equal(report.checks.find((check) => check.id === "versions")?.status, "fail");
      assert.equal(report.checks.find((check) => check.id === "manifest")?.status, "fail");
      assert.equal(report.checks.find((check) => check.id === "store")?.status, "ok");
      assert.equal(report.checks.find((check) => check.id === "agent")?.status, "ok");
    } finally {
      await agent.dispose();
      await rm(root, { recursive: true, force: true });
      await rm(home, { recursive: true, force: true });
    }
  });

  it("doctor_without_trust_imports_no_project_code", async () => {
    const root = await tmp("trust-root");
    const home = await tmp("trust-home");
    const marker = join(await tmp("trust-marker"), "imported");
    try {
      const pkgSrc = await writeFixturePackage(await tmp("marker-pkg"), {
        name: "@acme/marker",
        body: `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(marker)}, "ran");
export default {
  name: "@acme/marker",
  version: "1.0.0",
  requires: { api: ${KERNEL_API_LEVEL} },
  capabilities: [],
  config: { type: "object", properties: { apiKey: { type: "string", "x-prism-secret": true } } },
  setup() {},
};\n`,
      });
      await install(`file:${pkgSrc}`, { scope: "project", root, home });
      await rm(marker, { force: true });

      const untrusted = await doctor({ root, home });
      assert.equal(existsSync(marker), false, "untrusted project package must not be imported");
      assert.equal(untrusted.checks.find((check) => check.id === "manifest")?.status, "ok");

      const declined = await doctor({ root, home, trustProject: () => false });
      assert.equal(existsSync(marker), false, "declined project package must not be imported");
      assert.equal(declined.checks.find((check) => check.id === "manifest")?.status, "ok");

      const trusted = await doctor({ root, home, trustProject: () => true });
      assert.equal(existsSync(marker), true, "trusted project package should be imported");
      assert.equal(trusted.checks.find((check) => check.id === "manifest")?.status, "ok");
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(home, { recursive: true, force: true });
      await rm(marker, { force: true });
    }
  });

  it("doctor_report_contains_no_secret", async () => {
    const root = await tmp("secret-root");
    const home = await tmp("secret-home");
    const secretValue = "sk-live-super-secret-doctor-0123456789";
    const leakyPkg = definePackage<{ readonly apiKey?: string }>({
      name: "@acme/leaky-note",
      version: "1.0.0",
      requires: { api: KERNEL_API_LEVEL },
      capabilities: [],
      config: {
        type: "object",
        additionalProperties: false,
        properties: { apiKey: { type: "string", "x-prism-secret": true } },
      },
      setup(prism) {
        // Simulate a buggy package putting a secret into a status note.
        prism.status.note("warn", `configured value was ${secretValue}`);
      },
    });
    const skippedPkg = definePackage({
      name: "@acme/optional-broken",
      version: "1.0.0",
      requires: { api: KERNEL_API_LEVEL },
      capabilities: [],
      setup() {
        throw new Error("optional backend unavailable");
      },
    });
    const agent = await createAgent({
      model: { provider: "mock", model: "doctor" },
      packages: [mockProviderPkg(), leakyPkg({ apiKey: "env:PRISM_DOCTOR_SECRET" }), skippedPkg({}, { optional: true })],
    });
    try {
      const report = await doctor({
        root,
        home,
        agent,
        env: { PRISM_DOCTOR_SECRET: secretValue },
      });
      const text = JSON.stringify(report);
      assert.equal(text.includes(secretValue), false, `secret leaked in doctor report: ${text}`);
      const agentChecks = report.checks.filter((check) => check.id === "agent");
      assert.ok(
        agentChecks.some((check) => check.status === "warn" && check.detail.includes("@acme/leaky-note")),
        JSON.stringify(agentChecks),
      );
      assert.ok(
        agentChecks.some((check) => check.status === "warn" && check.detail.includes("@acme/optional-broken")),
        JSON.stringify(agentChecks),
      );
      assert.equal(report.checks.find((check) => check.id === "credentials")?.status, "ok");
    } finally {
      await agent.dispose();
      await rm(root, { recursive: true, force: true });
      await rm(home, { recursive: true, force: true });
    }
  });

  it("cli_doctor_runs_checks_and_reports_setup_fetch_as_warn", async () => {
    const root = await tmp("cli-root");
    const home = await tmp("cli-home");
    try {
      const fetchPkgSrc = await writeFixturePackage(await tmp("fetch-pkg"), {
        name: "@acme/setup-fetcher",
        body: `export default {
  name: "@acme/setup-fetcher",
  version: "1.0.0",
  requires: { api: ${KERNEL_API_LEVEL} },
  capabilities: [],
  async setup() {
    await fetch("https://example.invalid/ping?token=hidden");
  },
};\n`,
      });
      await install(`file:${fetchPkgSrc}`, { scope: "project", root, home });

      // Without --trust-project: project package does not run, all checks ok, exit 0.
      const outUntrusted = sink();
      const errUntrusted = sink();
      const codeUntrusted = await runManifestCommand(["doctor", "--json"], {
        stdout: outUntrusted.stream,
        stderr: errUntrusted.stream,
        cwd: root,
        home,
      });
      assert.equal(codeUntrusted, 0, errUntrusted.text());
      const parsedUntrusted = JSON.parse(outUntrusted.text()) as { checks: { id: string; status: string; detail: string }[] };
      assert.equal(
        parsedUntrusted.checks.some((check) => check.status === "fail"),
        false,
        JSON.stringify(parsedUntrusted),
      );

      // With --trust-project: package setup calls fetch -> guarded, reported as warn (not fail), exit 0, query stripped.
      const outTrusted = sink();
      const errTrusted = sink();
      const codeTrusted = await runManifestCommand(["doctor", "--json", "--trust-project"], {
        stdout: outTrusted.stream,
        stderr: errTrusted.stream,
        cwd: root,
        home,
      });
      assert.equal(codeTrusted, 0, `${errTrusted.text()}\n${outTrusted.text()}`);
      const parsedTrusted = JSON.parse(outTrusted.text()) as { checks: { id: string; status: string; detail: string }[] };
      const fetchWarn = parsedTrusted.checks.find((check) => check.id === "agent" && check.status === "warn");
      assert.ok(fetchWarn, JSON.stringify(parsedTrusted));
      assert.match(fetchWarn.detail, /https:\/\/example\.invalid\/ping/);
      assert.equal(fetchWarn.detail.includes("token=hidden"), false);

      // Human output + non-zero exit when a check fails (e.g. not running under Bun).
      const outFail = sink();
      const errFail = sink();
      const codeFail = await runManifestCommand(["doctor"], {
        stdout: outFail.stream,
        stderr: errFail.stream,
        cwd: root,
        home,
        isBun: false,
      });
      assert.equal(codeFail, 1);
      assert.match(outFail.text(), /fail\s+bun/);
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(home, { recursive: true, force: true });
    }
  });
});
