import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { AgentConfig, PackageAPI, PackageInstance, PackageLoadErrorCode, PackageSource } from "../index.js";
import { CAPABILITIES, type Capability } from "../packages/capabilities.js";
import type { PackageConfigSource } from "../packages/config.js";

/**
 * Phase 3 freeze (plan 147 Task 6). The package surface Phase 3 builds on is pinned as data.
 * A rename, addition, or removal fails here. The failure names docs/packages.md so the
 * contract and the prose move together.
 */

const DOC = "docs/packages.md";

const FROZEN_PACKAGE_API: readonly (keyof PackageAPI)[] = [
  "name",
  "config",
  "configSources",
  "ceilings",
  "packages",
  "hooks",
  "slots",
  "tools",
  "skills",
  "providers",
  "commands",
  "models",
  "credentials",
  "state",
  "services",
  // Plan 232 Task 2: opens a linked child session; needs the `sessions` capability.
  "sessions",
  "host",
  "events",
  "status",
  "log",
  "onDispose",
];

const FROZEN_CAPABILITIES: readonly Capability[] = [
  "models",
  "host-ui",
  "session-state",
  "background",
  "credentials",
  // Plan 204 Task 2: writes through a writable slot; docs/packages.md lists it beside `credentials`.
  "credentials:write",
  // Plan 232 Task 2: `PackageAPI.sessions.open`.
  "sessions",
  // Plan 256 Task 3: another package's config in `packages.instances` results.
  "packages",
  "slot:loop",
  "slot:compaction",
  "slot:store",
  "slot:credentials",
];

const FROZEN_AGENT_CONFIG_PACKAGE_FIELDS: readonly (keyof AgentConfig)[] = ["packages", "packageConfig", "disable"];

const FROZEN_LOAD_ERROR_CODES: readonly PackageLoadErrorCode[] = [
  "config_unknown_key",
  "config_invalid",
  "secret_literal",
  "config_schema_unsupported",
  "definition_invalid",
  "kernel_range",
  "missing_package",
  "missing_service",
  "service_conflict",
  "dependency_cycle",
  "duplicate_package",
  "capability_missing",
  "setup_failed",
  "tool_conflict",
  "skill_conflict",
  "skill_too_large",
  "provider_conflict",
  "command_conflict",
  "unknown_command",
  "command_args_invalid",
  "unknown_disable_id",
  "state_not_json",
  "state_too_large",
  "state_not_ready",
  "unknown_package",
  "package_disabled",
  "self_instance",
  "registration_closed",
];

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type _codes = Equal<PackageLoadErrorCode, (typeof FROZEN_LOAD_ERROR_CODES)[number]>;
type _capabilities = Equal<Capability, (typeof FROZEN_CAPABILITIES)[number]>;
/**
 * Phase 4 (plan 150 Task 4): a code instance's config is the `code` layer, a `loadManifest` instance's is the
 * `manifest` layer, and `PackageInstance.source` says which. Changing either fails here on purpose.
 */
const FROZEN_CONFIG_SOURCES = ["default", "user", "project", "code", "host"] as const;
type _sources = Equal<PackageConfigSource, (typeof FROZEN_CONFIG_SOURCES)[number]>;
type _instance = Equal<keyof PackageInstance, "definition" | "config" | "optional" | "source">;
type _source = Equal<keyof PackageSource, "kind" | "scope" | "assigns" | "scopes">;
const _frozen: [_codes, _capabilities, _sources, _instance, _source] = [true, true, true, true, true];

const RETIRED_ROOT_EXPORTS = [
  "createExtensionKernel",
  "activateKernel",
  "forwardAgentEvents",
  "createExtensionEventBus",
  "createContributionRegistries",
  "createContributionRegistry",
  "registerDiscoveredContributions",
  "definePrismManifest",
  "parsePrismManifest",
  "defineProviderPackage",
  "loadManifestResource",
  "authMethodKey",
  "systemPromptContributionKey",
];

describe("package API freeze", () => {
  it("package_api_is_frozen_for_phase_3", () => {
    const doc = readFileSync(DOC, "utf8");
    const probe: Record<keyof PackageAPI, true> = {
      name: true,
      config: true,
      configSources: true,
      ceilings: true,
      packages: true,
      hooks: true,
      slots: true,
      tools: true,
      skills: true,
      providers: true,
      commands: true,
      models: true,
      credentials: true,
      state: true,
      services: true,
      sessions: true,
      host: true,
      events: true,
      status: true,
      log: true,
      onDispose: true,
    };
    assert.deepEqual(Object.keys(probe).sort(), [...FROZEN_PACKAGE_API].sort(), `PackageAPI members drifted. Update ${DOC}.`);
    for (const name of FROZEN_PACKAGE_API) assert.ok(doc.includes(`\`${name}\``), `${DOC} missing PackageAPI member ${name}`);
    void _frozen;
  });

  it("package_load_error_codes_are_frozen", () => {
    const doc = readFileSync(DOC, "utf8");
    assert.deepEqual([...CAPABILITIES].sort(), [...FROZEN_CAPABILITIES].sort(), `Capability union drifted. Update ${DOC}.`);
    for (const code of FROZEN_LOAD_ERROR_CODES) assert.ok(doc.includes(`\`${code}\``), `${DOC} missing PackageLoadError code ${code}`);
    for (const field of FROZEN_AGENT_CONFIG_PACKAGE_FIELDS) {
      assert.ok(doc.includes(`\`${field}\``), `${DOC} missing AgentConfig package field ${field}`);
    }
  });

  it("root_barrel_exports_no_extension_names", () => {
    const barrel = readFileSync("src/index.ts", "utf8");
    for (const name of RETIRED_ROOT_EXPORTS) {
      assert.equal(barrel.includes(name), false, `src/index.ts re-exported ${name}. The extension surface stays deleted. See ${DOC}.`);
    }
  });
});
