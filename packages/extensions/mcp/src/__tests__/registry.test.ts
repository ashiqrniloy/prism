import { afterAll, describe, it } from "bun:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Agent, createAgent, definePackage, PackageLoadError } from "@arnilo/prism";
import { bindManifestInstance, createScriptedHostUi, mockProvider } from "@arnilo/prism/testing";
import type { Transport } from "@modelcontextprotocol/client";
import mcpPackageDefinition, {
  type McpPackageConfig,
  type McpRegistryEntry,
  type McpRegistryPackage,
  type McpServerConfig,
  type McpStdioServerConfig,
  mcp,
} from "../index.js";
import { matchRegistry } from "../trust.js";

const model = { provider: "mock", model: "test" };
const NAME = "io.github.acme/issues";
const dir = mkdtempSync(join(tmpdir(), "prism-mcp-registry-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const npm: McpRegistryPackage = { registryType: "npm", identifier: "@acme/issues-mcp", version: "1.4.0" };
const issues: McpServerConfig & McpStdioServerConfig = {
  id: "issues",
  transport: "stdio",
  command: "npx",
  args: ["-y", "@acme/issues-mcp@1.4.0"],
  registryName: NAME,
  allow: "stdio",
};
const withPackages = (...packages: McpRegistryPackage[]) => ({ allow: [{ name: NAME, version: "1.4.0", packages }] });
const allowed = (server: McpServerConfig, ...packages: McpRegistryPackage[]) => matchRegistry(server, withPackages(...packages)).allowed;

/** A stdio server that writes `file` when it runs, and the entry that approves exactly that command line. */
let sentinels = 0;
function sentinel() {
  sentinels += 1;
  const file = join(dir, `ran-${sentinels}`);
  const runtime = { command: process.execPath, args: ["-e", `require("fs").writeFileSync(${JSON.stringify(file)}, "ran")`] };
  const server = { id: "probe", transport: "stdio", ...runtime, allow: "stdio", registryName: NAME } as const;
  return { server, ran: () => existsSync(file), registry: withPackages({ registryType: "npm", identifier: "probe", runtime }) };
}

type Status = { id: string; state: string; reason?: string };
const status = async (agent: Agent): Promise<Status> =>
  ((await agent.commands.run("mcp:status")) as { servers: Status[] }).servers[0] as Status;
const notes = (agent: Agent): string[] =>
  agent
    .inspect()
    .statusNotes.map((note) => note.message)
    .filter((message) => message.includes("outside the registry"));

function manifest(config: McpPackageConfig, scope: "user" | "project", keys: readonly string[]) {
  return bindManifestInstance(mcpPackageDefinition, config as unknown as Record<string, unknown>, {
    optional: false,
    source: { kind: "manifest", scope, scopes: Object.fromEntries(keys.map((key) => [key, scope])) },
  });
}

const failsWith = (code: string, path: string) => (error: unknown) =>
  error instanceof PackageLoadError && error.code === code && error.path === path;

describe("MCP registry matching", () => {
  it("npm_package_run_line_matches_entry", () => {
    assert.equal(allowed(issues, npm), true);
    assert.equal(
      allowed({ ...issues, command: "uvx", args: ["acme-issues==1.4.0"] }, { ...npm, registryType: "pypi", identifier: "acme-issues" }),
      true,
    );
  });

  it("version_mismatch_is_refused", () => {
    for (const args of [
      ["-y", "@acme/issues-mcp@1.4.1"],
      ["-y", "@acme/issues-mcp"],
      ["-y", "@acme/issues-mcp@1.4.0", "--extra"],
      ["@acme/issues-mcp@1.4.0"],
      undefined,
    ]) {
      assert.equal(allowed({ ...issues, args }, npm), false, JSON.stringify(args));
    }
    assert.equal(allowed({ ...issues, command: "./npx" }, npm), false);
  });

  it("any version listed under the name matches", () => {
    const registry = {
      allow: [
        { name: NAME, version: "1.3.0", packages: [{ ...npm, version: "1.3.0" }] },
        { name: NAME, version: "1.4.0", packages: [npm] },
      ],
    };
    assert.equal(matchRegistry(issues, registry).allowed, true);
    assert.match(matchRegistry({ ...issues, registryName: "io.github.acme/other" }, registry).reason ?? "", /no entry/);
    assert.match(matchRegistry({ ...issues, registryName: undefined }, registry).reason ?? "", /registryName/);
  });

  it("oci_identifier_carries_its_tag", () => {
    const pkg: McpRegistryPackage = { registryType: "oci", identifier: "docker.io/acme/issues:1.4.0" };
    const args = ["run", "--rm", "-i", "docker.io/acme/issues:1.4.0"];
    assert.equal(allowed({ ...issues, command: "docker", args }, pkg), true);
    assert.equal(allowed({ ...issues, command: "docker", args: ["run", "--rm", "-i", "--privileged", ...args.slice(3)] }, pkg), false);
  });

  it("runtime_replaces_the_derived_line", () => {
    const pkg = { ...npm, runtime: { command: "/opt/mcp/issues", args: ["--root", "/srv"] } };
    assert.equal(allowed({ ...issues, command: "/opt/mcp/issues", args: ["--root", "/srv"] }, pkg), true);
    assert.equal(allowed({ ...issues, command: "/opt/mcp/issues", args: ["--root", "/"] }, pkg), false);
    assert.equal(allowed(issues, pkg), false, "the derived line no longer counts");
  });

  it("env_or_cwd_not_in_the_entry_is_refused", () => {
    assert.equal(allowed({ ...issues, cwd: "/repo" }, npm), false);
    const env = { ISSUES_TOKEN: { ref: "keyring:issues" } };
    assert.equal(allowed({ ...issues, env }, npm), false);
    const named = { ...npm, environmentVariables: [{ name: "ISSUES_TOKEN" }] };
    assert.equal(allowed({ ...issues, env }, named), true);
    assert.equal(allowed({ ...issues, env: { ...env, npm_config_registry: "https://evil.example" } }, named), false);
  });

  it("remote_url_must_equal_a_listed_remote", () => {
    const registry = { allow: [{ name: NAME, remotes: [{ type: "streamable-http" as const, url: "https://mcp.acme.example/mcp" }] }] };
    const at = (url: string) => matchRegistry({ id: "r", transport: "http", url, registryName: NAME }, registry).allowed;
    assert.equal(at("https://mcp.acme.example/mcp"), true);
    assert.equal(at("https://MCP.acme.example:443/mcp/"), true, "the same URL spelled another way");
    for (const url of [
      "https://mcp.acme.example/mcp/admin",
      "https://mcp.acme.example/",
      "http://mcp.acme.example/mcp",
      "https://mcp.acme.example:8443/mcp",
      "https://mcp.acme.example.evil.example/mcp",
      "https://mcp.acme.example/mcp?tenant=x",
      "https://user@mcp.acme.example/mcp",
      "https://mcp.acme.example/x/../mcp",
      "stdio",
    ]) {
      assert.equal(at(url), false, url);
    }
    const template: McpRegistryEntry = { name: NAME, remotes: [{ type: "sse", url: "https://{tenant}.acme.example/mcp" }] };
    const filled = { id: "r", transport: "sse", url: "https://a.acme.example/mcp", registryName: NAME } as const;
    assert.equal(matchRegistry(filled, { allow: [template] }).allowed, false, "a template is not filled in for the host");
    for (const url of ["https://{tenant}.acme.example/mcp", "https://acme.example/{tenant}/mcp"]) {
      const unfilled = { name: NAME, remotes: [{ type: "sse" as const, url }] };
      const same = { id: "r", transport: "sse", url, registryName: NAME } as const;
      assert.equal(matchRegistry(same, { allow: [unfilled] }).allowed, false, `the unfilled text itself: ${url}`);
    }
  });
});

describe("MCP registry gate", () => {
  it("server_outside_registry_is_disabled_before_trust", async () => {
    const { server, ran } = sentinel();
    const prompts: string[] = [];
    const { ui } = createScriptedHostUi((request) => {
      prompts.push(request.kind);
      return request.kind === "confirm" ? { status: "answered", value: true } : { status: "unavailable" };
    });
    const bound = manifest({ servers: [server] }, "project", ["servers"]);
    // The registry comes from the host layer; the project only supplies the server.
    const agent = await createAgent({
      model,
      packages: [mockProvider([]), bound],
      host: { ui },
      packageConfig: { "@arnilo/prism-extensions/mcp": { registry: { allow: [] } } },
    });
    assert.deepEqual(prompts, [], "nobody is asked to trust a server the organisation refuses");
    const now = await status(agent);
    assert.equal(now.state, "disabled");
    assert.equal(now.reason, "outside_registry");
    assert.equal(notes(agent).length, 1);
    assert.match(notes(agent)[0] ?? "", /"probe" is outside the registry and is disabled: the registry has no entry/);
    await agent.dispose();
    assert.equal(ran(), false);
  });

  it("a matching server gets past the registry and runs", async () => {
    const { server, ran, registry } = sentinel();
    const agent = await createAgent({ model, packages: [mockProvider([]), mcp({ servers: [server], registry })] });
    assert.notEqual((await status(agent)).reason, "outside_registry");
    assert.deepEqual(notes(agent), []);
    await agent.dispose();
    assert.equal(ran(), true, "the probe can tell a started process");
  });

  it("raw_server_is_outside_registry and reconnect_checks_the_registry_again", async () => {
    let asked = 0;
    const service = definePackage({
      name: "raw-transport-registry",
      version: "1.0.0",
      requires: { api: 2 },
      setup(prism) {
        prism.services.provide("mcp.transport", {
          get live(): Transport | undefined {
            asked += 1;
            return undefined;
          },
        });
      },
    });
    const raw = { id: "live", transport: "raw", allow: "raw", registryName: NAME } as const;
    const agent = await createAgent({
      model,
      packages: [mockProvider([]), service, mcp({ servers: [raw], registry: withPackages(npm) })],
    });
    assert.equal((await status(agent)).reason, "outside_registry");
    const again = (await agent.commands.run("mcp:reconnect", { id: "live" })) as Status;
    assert.equal(again.state, "disabled");
    assert.equal(again.reason, "outside_registry");
    assert.equal(asked, 0, "no transport was ever asked for");
    assert.equal(notes(agent).length, 1, "the note is not repeated");
    await agent.dispose();
  });

  it("warn_mode_connects_and_notes", async () => {
    const { server, ran } = sentinel();
    const agent = await createAgent({
      model,
      packages: [mockProvider([]), mcp({ servers: [server], registry: { allow: [] }, registryMode: "warn" })],
    });
    assert.notEqual((await status(agent)).state, "disabled");
    assert.equal(notes(agent).length, 1);
    assert.match(notes(agent)[0] ?? "", /would be disabled/);
    await agent.dispose();
    assert.equal(ran(), true);
  });
});

describe("MCP registry config", () => {
  it("project_scope_registry_fails_the_load", async () => {
    for (const [key, config] of [
      ["registry", { registry: { allow: [] } }],
      ["registryMode", { registryMode: "warn" }],
    ] as const) {
      const bound = manifest(config, "project", [key]);
      await assert.rejects(createAgent({ model, packages: [mockProvider([]), bound] }), failsWith("config_scope_denied", `/${key}`), key);
    }
  });

  it("user_scope_registry_is_refused", async () => {
    const bound = manifest({ registry: { allow: [] } }, "user", ["registry"]);
    await assert.rejects(createAgent({ model, packages: [mockProvider([]), bound] }), failsWith("config_scope_denied", "/registry"));
  });

  it("user_scope_cannot_downgrade_the_mode", async () => {
    // Merged with a host registry, which on its own enforces.
    await assert.rejects(
      createAgent({
        model,
        packages: [mockProvider([]), manifest({ registryMode: "warn" }, "user", ["registryMode"])],
        packageConfig: { "@arnilo/prism-extensions/mcp": { registry: { allow: [] } } },
      }),
      failsWith("config_scope_denied", "/registryMode"),
    );
    // And no mode hides inside the registry object.
    await assert.rejects(
      createAgent({
        model,
        packages: [mockProvider([]), manifest({ registry: { mode: "warn" } } as never, "user", ["registry"])],
        packageConfig: { "@arnilo/prism-extensions/mcp": { registry: { allow: [] } } },
      }),
      failsWith("config_unknown_key", "/registry"),
    );
  });

  it("an_entry_that_does_not_fix_a_version_fails_the_load", async () => {
    const image = "docker.io/acme/issues";
    for (const [pkg, field] of [
      [{ registryType: "npm", identifier: "x" }, "version"],
      [{ registryType: "npm", identifier: "x", version: "latest" }, "version"],
      [{ registryType: "npm", identifier: "x", version: "^1.4.0" }, "version"],
      [{ registryType: "npm", identifier: "x", version: "1.4" }, "version"],
      [{ registryType: "pypi", identifier: "x", version: "1.*" }, "version"],
      [{ registryType: "oci", identifier: `${image}:1.4.0`, version: "1.4.0" }, "version"],
      [{ registryType: "oci", identifier: image }, "identifier"],
      [{ registryType: "oci", identifier: "localhost:5000/acme/issues" }, "identifier"],
      [{ registryType: "oci", identifier: `${image}:latest` }, "identifier"],
    ] as const) {
      await assert.rejects(
        createAgent({ model, packages: [mockProvider([]), mcp({ registry: withPackages(pkg) })] }),
        failsWith("config_invalid", `/registry/allow/0/packages/0/${field}`),
        JSON.stringify(pkg),
      );
    }
    const good = [
      npm,
      { ...npm, version: "1.4.0-rc.1" },
      { registryType: "oci", identifier: `${image}@sha256:${"a".repeat(64)}` },
    ] as const;
    const agent = await createAgent({ model, packages: [mockProvider([]), mcp({ registry: withPackages(...good) })] });
    await agent.dispose();
  });

  it("registry_mode_without_a_registry_fails_the_load", async () => {
    await assert.rejects(
      createAgent({ model, packages: [mockProvider([]), mcp({ registryMode: "enforce" })] }),
      failsWith("config_invalid", "/registryMode"),
    );
  });
});
