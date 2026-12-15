import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { createHookBus } from "../hooks/index.js";
import { createSlotDefaults, createSlotRegistry, definePackage, type PackageAPI, PackageLoadError } from "../index.js";
import type { Capability } from "../packages/capabilities.js";
import { loadPackages } from "../packages/loader.js";
import { SLOT_NAMES } from "../slots/index.js";

/**
 * Plan 256 Task 16: `loadPackages` was split into modules, and each `PackageAPI` member keeps its own
 * `requireCapability` call. Every function member of the API is classified below as gated (with the capability it
 * needs) or ungated; a new member, or a gated member that loses its check, fails this suite.
 */

type Api = PackageAPI<any>;
type Call = (api: Api) => unknown;

interface Gate {
  /** Dotted member path, as `functionPaths` lists it. */
  readonly member: string;
  /** The capability whose absence must fail the call with `capability_missing`. */
  readonly needs: Capability;
  /** Capabilities declared alongside, so only `needs` is missing (a member gated on two capabilities). */
  readonly also?: readonly Capability[];
  readonly call: Call;
}

const MODEL = "mock/demo";

const GATES: readonly Gate[] = [
  ...SLOT_NAMES.map(
    (slot): Gate => ({
      member: `slots.${slot}.provide`,
      needs: `slot:${slot}` as Capability,
      call: (api) => api.slots[slot].provide({} as never),
    }),
  ),
  { member: "host.ui.request", needs: "host-ui", call: (api) => api.host.ui!.request({ kind: "notify", message: "m" } as never) },
  { member: "sessions.open", needs: "sessions", call: (api) => api.sessions.open({} as never) },
  { member: "models.client", needs: "models", call: (api) => api.models.client(MODEL) },
  { member: "models.embeddings", needs: "models", call: (api) => api.models.embeddings(MODEL) },
  { member: "models.decisions", needs: "models", call: (api) => api.models.decisions(MODEL) },
  { member: "credentials.resolve", needs: "credentials", call: (api) => api.credentials.resolve("env:PRISM_GATE_TEST") },
  {
    member: "credentials.store",
    needs: "credentials",
    also: ["credentials:write"],
    call: (api) => api.credentials.store?.("keyring:gate", { type: "api_key", value: "v" }),
  },
  {
    member: "credentials.delete",
    needs: "credentials",
    also: ["credentials:write"],
    call: (api) => api.credentials.delete?.("keyring:gate"),
  },
  { member: "state.session", needs: "session-state", call: (api) => api.state.session("gate-session", 0) },
  { member: "state.log", needs: "session-state", call: (api) => api.state.log("gate-log") },
];

/** Members no capability gates. `hooks.*` and `log.*` are the registrar's and logger's own methods. */
const UNGATED = new Set([
  "packages.instances", // `packages` gates whether config is shown, not the call: pinned in package-loader.test.ts
  "slots.*.default",
  "tools.register",
  "tools.source",
  "tools.list",
  "skills.register",
  "skills.list",
  "skills.get",
  "skills.addDir",
  "providers.register",
  "commands.register",
  "state.agent",
  "services.provide",
  "services.consume",
  "services.require",
  "events.emit",
  "status.note",
  "onDispose",
]);
const UNGATED_PREFIXES = ["hooks.", "log."];

/** Every callable member of `api`, as dotted paths; slot names collapse to `*`. Getters are not invoked. */
function functionPaths(value: object, prefix = ""): string[] {
  const out: string[] = [];
  for (const key of Object.keys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || descriptor.get) continue;
    const path = prefix === "slots." ? `slots.*` : `${prefix}${key}`;
    const member = descriptor.value;
    if (typeof member === "function") out.push(path);
    else if (
      typeof member === "object" &&
      member !== null &&
      !Array.isArray(member) &&
      !["config", "configSources", "ceilings"].includes(key)
    )
      out.push(...functionPaths(member, `${path}.`));
  }
  return [...new Set(out)];
}

/** Loads one package declaring `capabilities` and hands back its API once setup is complete. */
async function apiWith(capabilities: readonly Capability[]): Promise<Api> {
  let captured: Api | undefined;
  const pkg = definePackage<any>({
    name: "gate-probe",
    version: "1.0.0",
    requires: { api: 3 },
    capabilities: [...capabilities],
    setup(api) {
      captured = api;
    },
  });
  await loadPackages({
    inputs: [pkg()],
    bus: createHookBus(),
    slots: createSlotRegistry(createSlotDefaults()),
    kernelVersion: "0.15.0",
  });
  assert.ok(captured);
  return captured;
}

async function outcome(call: () => unknown): Promise<unknown> {
  try {
    await call();
    return undefined;
  } catch (error) {
    return error;
  }
}

const isCapabilityMissing = (error: unknown, capability: Capability): boolean =>
  error instanceof PackageLoadError && error.code === "capability_missing" && error.message.includes(`"${capability}"`);

describe("PackageAPI capability gates (plan 256 Task 16)", () => {
  it("every_gated_package_api_member_requires_its_capability", async () => {
    for (const gate of GATES) {
      const without = await apiWith(gate.also ?? []);
      const denied = await outcome(() => gate.call(without));
      assert.ok(isCapabilityMissing(denied, gate.needs), `${gate.member} without "${gate.needs}": ${String(denied)}`);

      // With the capability the gate passes: the call may still fail for another reason, never this one.
      const withIt = await apiWith([gate.needs, ...(gate.also ?? [])]);
      const allowed = await outcome(() => gate.call(withIt));
      assert.ok(!isCapabilityMissing(allowed, gate.needs), `${gate.member} with "${gate.needs}": ${String(allowed)}`);
    }
  });

  it("credentials_write_members_exist_only_with_credentials_write", async () => {
    const api = await apiWith(["credentials"]);
    assert.equal(api.credentials.store, undefined);
    assert.equal(api.credentials.delete, undefined);
  });

  it("every_package_api_member_is_classified_as_gated_or_ungated", async () => {
    const all: readonly Capability[] = [
      "models",
      "host-ui",
      "session-state",
      "credentials",
      "credentials:write",
      "sessions",
      "packages",
      ...SLOT_NAMES.map((slot) => `slot:${slot}` as Capability),
    ];
    const members = functionPaths(await apiWith(all));
    const gated = new Set(GATES.map((gate) => gate.member.replace(/^slots\.[^.]+\./, "slots.*.")));
    const unclassified = members.filter(
      (member) => !gated.has(member) && !UNGATED.has(member) && !UNGATED_PREFIXES.some((prefix) => member.startsWith(prefix)),
    );
    assert.deepEqual(unclassified, [], "classify each new PackageAPI member in GATES or UNGATED");
    for (const member of gated) assert.ok(members.includes(member), `${member} is listed in GATES but is not on the API`);
  });
});
