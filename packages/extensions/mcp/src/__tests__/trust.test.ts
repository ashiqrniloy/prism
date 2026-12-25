import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import type { PackageAPI } from "@arnilo/prism";
import type { McpPackageConfig, McpServerConfig } from "../config.js";
import { checkServerTrust, mcpServerFingerprint } from "../trust.js";

const stdio = {
  id: "fs",
  transport: "stdio",
  command: "npx",
  args: ["@modelcontextprotocol/server-filesystem", "/repo"],
  cwd: "/repo",
  env: { TOKEN: { ref: "keyring:fs-token" }, NODE_OPTIONS: "--max-old-space-size=512" },
} as const satisfies McpServerConfig;

/** A project-scope server with a scripted confirm; records the prompts it was shown. */
function projectPrism(answer: boolean) {
  const prompts: Array<{ title?: string; detail?: string }> = [];
  const prism = {
    configSources: { servers: "project" },
    host: {
      ui: {
        request: async (request: { title?: string; detail?: string }) => {
          prompts.push(request);
          return { status: "answered", value: answer };
        },
      },
    },
  } as unknown as PackageAPI<McpPackageConfig>;
  return { prism, prompts };
}

describe("MCP server trust", () => {
  it("env_value_change_asks_again", () => {
    const base = mcpServerFingerprint(stdio);
    for (const env of [
      { ...stdio.env, NODE_OPTIONS: "--require ./x.js" },
      { ...stdio.env, LD_PRELOAD: "./evil.so" },
      { ...stdio.env, PATH: "./bin" },
      { ...stdio.env, TOKEN: { ref: "env:OTHER_TOKEN" } },
      // A literal that spells a ref is not the ref.
      { ...stdio.env, TOKEN: "ref:keyring:fs-token" },
    ]) {
      assert.notEqual(mcpServerFingerprint({ ...stdio, env }), base, JSON.stringify(env));
    }
  });

  it("unchanged_server_keeps_its_fingerprint", () => {
    // Two loads of the same config, env written in another key order.
    const again = { ...stdio, args: [...stdio.args], env: { NODE_OPTIONS: stdio.env.NODE_OPTIONS, TOKEN: { ref: "keyring:fs-token" } } };
    assert.equal(mcpServerFingerprint(again), mcpServerFingerprint(stdio));
  });

  it("host_limits_change_the_fingerprint_only_when_set", () => {
    // Fingerprints that hosts stored for servers without limits stay valid.
    assert.equal(
      mcpServerFingerprint({ id: "a", transport: "stdio", command: "npx", args: ["x"] }),
      "04da3768681211c4a7cc12771024449014bf9ec4a65759d2276224607b87ee72",
    );
    const base = mcpServerFingerprint(stdio);
    const pin = `sha256:${"a".repeat(64)}`;
    const limited = [
      { ...stdio, tools: { deny: ["delete_*"] } },
      { ...stdio, pins: { get: pin } },
      { ...stdio, pinMode: "strict" as const },
    ].map(mcpServerFingerprint);
    assert.equal(new Set([base, ...limited]).size, 4);
    assert.equal(mcpServerFingerprint({ ...stdio, registryName: "io.github.acme/fs" }), base, "naming an entry grants nothing");
    assert.equal(
      mcpServerFingerprint({ ...stdio, pins: { a: pin, b: pin } }),
      mcpServerFingerprint({ ...stdio, pins: { b: pin, a: pin } }),
    );
  });

  it("prompt_shows_env_values_and_ref_names_not_secrets", async () => {
    const { prism, prompts } = projectPrism(true);
    assert.equal(await checkServerTrust(stdio, prism, new Set(), new Set()), true);
    assert.equal(prompts.length, 1);
    assert.equal(prompts[0]?.title, 'Allow MCP server "fs"?');
    assert.equal(
      prompts[0]?.detail,
      [
        "Command: npx @modelcontextprotocol/server-filesystem /repo",
        "Cwd: /repo",
        "Env: NODE_OPTIONS=--max-old-space-size=512, TOKEN=ref:keyring:fs-token",
      ].join("\n"),
    );
  });

  it("prompt_for_a_url_server_names_oauth", async () => {
    const { prism, prompts } = projectPrism(false);
    const server = {
      id: "remote",
      transport: "http",
      url: "https://mcp.example.com/mcp",
      auth: { kind: "oauth", tokens: "keyring:remote-oauth" },
    } as const satisfies McpServerConfig;
    assert.equal(await checkServerTrust(server, prism, new Set(), new Set()), false);
    assert.equal(prompts[0]?.detail, "URL: https://mcp.example.com/mcp\nOAuth: yes (tokens keyring:remote-oauth)");
  });

  it("a trusted fingerprint stops matching once an env value changes", async () => {
    const trusted = new Set([mcpServerFingerprint(stdio)]);
    const known = new Set<string>();
    const first = projectPrism(false);
    assert.equal(await checkServerTrust(stdio, first.prism, trusted, known), true);
    assert.equal(first.prompts.length, 0);
    const changed = { ...stdio, env: { ...stdio.env, NODE_OPTIONS: "--require ./x.js" } };
    const second = projectPrism(false);
    assert.equal(await checkServerTrust(changed, second.prism, trusted, known), false);
    assert.equal(second.prompts.length, 1);
    assert.match(second.prompts[0]?.detail ?? "", /NODE_OPTIONS=--require \.\/x\.js/);
  });
});
