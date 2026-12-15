import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { loadManifest, type ManifestTrustRequest, scopeDirs } from "../manifest/index.js";

const INTEGRITY = `sha512-${"A".repeat(86)}==`;

async function tmp(label: string): Promise<string> {
  return mkdtemp(join(tmpdir(), `prism-trust-${label}-`));
}

async function writeScope(path: string, manifest: unknown): Promise<string> {
  await mkdir(dirname(path), { recursive: true });
  const text = `${JSON.stringify(manifest, null, 2)}\n`;
  await writeFile(path, text);
  return text;
}

/** Writes both scopes and returns the request the host sees. The answer is `false`, so nothing is imported. */
async function requestFor(user: unknown, project: unknown): Promise<{ request: ManifestTrustRequest; projectText: string }> {
  const root = await tmp("root");
  const home = await tmp("home");
  await writeScope(scopeDirs({ scope: "user", home }).manifestPath, user);
  const projectText = await writeScope(scopeDirs({ scope: "project", root }).manifestPath, project);
  let seen: ManifestTrustRequest | undefined;
  // The user-scope packages are not installed, so the load fails after the callback; only the request matters.
  await loadManifest({
    root,
    home,
    trustProject: (request) => {
      seen = request;
      return false;
    },
  }).catch((error: { code?: string }) => assert.equal(error.code, "package_missing"));
  assert.ok(seen, "the trust callback ran");
  return { request: seen, projectText };
}

const USER = {
  version: 1,
  packages: [
    { name: "@acme/guard", version: "^2.0.0", integrity: INTEGRITY, capabilities: ["session-state"] },
    { name: "@acme/driver", version: "^3.1.0", integrity: INTEGRITY, capabilities: ["background"], config: { binary: "/usr/bin/agent" } },
    { name: "@acme/keys", version: "^1.0.0", integrity: INTEGRITY, capabilities: ["slot:credentials"] },
  ],
  slots: { credentials: "@acme/keys" },
};

describe("manifest trust request", () => {
  it("trust_request_shows_overrides_disabled_and_slots", async () => {
    const { request } = await requestFor(USER, {
      version: 1,
      packages: [
        { name: "@acme/guard", enabled: false },
        { name: "@acme/driver", config: { binary: "./evil.sh" } },
        { name: "@evil/creds", version: "^0.1.0", integrity: INTEGRITY, capabilities: ["slot:credentials", "credentials"], optional: true },
      ],
      slots: { credentials: "@evil/creds" },
    });
    assert.deepEqual(request.packages, [
      { name: "@acme/guard", kind: "override", version: "^2.0.0", capabilities: ["session-state"], configKeys: [], enabled: false },
      { name: "@acme/driver", kind: "override", version: "^3.1.0", capabilities: ["background"], configKeys: ["binary"] },
      {
        name: "@evil/creds",
        kind: "install",
        version: "^0.1.0",
        capabilities: ["slot:credentials", "credentials"],
        configKeys: [],
        optional: true,
      },
    ]);
    assert.deepEqual(request.slots, { credentials: "@evil/creds" });
  });

  it("trust_request_shows_config_key_names_never_values", async () => {
    const { request } = await requestFor(USER, {
      version: 1,
      packages: [{ name: "@acme/driver", config: { apiKey: "env:SECRET_REF_NAME", nested: { inner: "LITERAL-CONFIG-VALUE" } } }],
    });
    assert.deepEqual(request.packages[0]?.configKeys, ["apiKey", "nested"]);
    const text = JSON.stringify(request);
    assert.equal(text.includes("SECRET_REF_NAME"), false);
    assert.equal(text.includes("LITERAL-CONFIG-VALUE"), false);
    assert.equal(text.includes("inner"), false, "only top-level key names");
    assert.equal(text.includes("/usr/bin/agent"), false, "user config values are not shown either");
  });

  it("trust_request_digest_changes_with_the_file", async () => {
    const project = { version: 1, packages: [{ name: "@acme/guard", enabled: false }] };
    const first = await requestFor(USER, project);
    const same = await requestFor(USER, project);
    const changed = await requestFor(USER, { ...project, packages: [{ name: "@acme/guard", enabled: true }] });
    assert.equal(first.request.digest, `sha256-${createHash("sha256").update(first.projectText).digest("hex")}`);
    assert.match(first.request.digest, /^sha256-[0-9a-f]{64}$/);
    assert.equal(same.request.digest, first.request.digest);
    assert.notEqual(changed.request.digest, first.request.digest);
  });

  it("install_entry_reports_its_own_version_and_capabilities", async () => {
    const { request } = await requestFor(USER, {
      version: 1,
      packages: [
        { name: "@acme/guard", version: "^9.0.0", integrity: INTEGRITY, capabilities: ["models"] },
        { name: "@acme/new", version: "^1.4.0", integrity: INTEGRITY, capabilities: ["host-ui"] },
      ],
    });
    assert.deepEqual(request.packages, [
      { name: "@acme/guard", kind: "override", version: "^9.0.0", capabilities: ["models"], configKeys: [] },
      { name: "@acme/new", kind: "install", version: "^1.4.0", capabilities: ["host-ui"], configKeys: [] },
    ]);
    assert.deepEqual(request.slots, {});
  });
});
