import { afterEach, describe, it } from "bun:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgent, createMemorySessionStore, type ProviderRequest, validateJsonSchema } from "@arnilo/prism";
import { mockProvider, providerDone, providerTextDelta } from "@arnilo/prism/testing";
import { MemoryValidationError } from "@arnilo/prism-memory-system/core";
import memorySystem from "../../index.js";
import { AGENT_PRESET_REVISION, CONVERSATIONAL_PRESET_REVISION, memoryFabricConfigSchema, resolveMemoryFabricConfig } from "../config.js";

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop() as string, { recursive: true, force: true });
});

async function tempRoot(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "prism-fabric-preset-"));
  dirs.push(dir);
  return dir;
}

/** The 188.10 Task 9 `fabric-x-tools` arm, spelled out field by field (`scripts/memory-bench/ablations.mjs` before 188.11). */
const ACCEPTED_ARM = { exchanges: {}, delivery: { priming: { inject: { query: "task", kinds: ["exchange"] } } }, semantic: true } as const;

/** Resolved config without the preset's own report, which a spelled-out config cannot carry. */
function withoutPreset(config: ReturnType<typeof resolveMemoryFabricConfig>): Record<string, unknown> {
  const { preset: _preset, ...rest } = config;
  return rest;
}

describe("the conversational preset (plan 188.11 Task 3)", () => {
  it("preset_conversational_resolves_to_the_accepted_arm", () => {
    const preset = resolveMemoryFabricConfig({ preset: "conversational" });
    assert.deepEqual(withoutPreset(preset), withoutPreset(resolveMemoryFabricConfig({ ...ACCEPTED_ARM })));
    assert.equal(preset.exchanges.enabled, true);
    assert.deepEqual(preset.delivery.priming.inject, { query: "task", kinds: ["exchange"] });
    assert.equal(preset.semantic, true);
    assert.deepEqual(preset.preset, { name: "conversational", revision: CONVERSATIONAL_PRESET_REVISION, overridden: [] });
  });

  it("preset_explicit_top_level_field_wins", () => {
    const preset = resolveMemoryFabricConfig({ preset: "conversational", delivery: { priming: { inject: { budgetTokens: 2000 } } } });
    assert.deepEqual(
      preset.delivery.priming.inject,
      { budgetTokens: 2000 },
      "the explicit inject replaces the preset's whole inject; nothing is deep-merged",
    );
    assert.equal(preset.exchanges.enabled, true, "fields the host did not give keep the preset value");
    assert.deepEqual(preset.preset?.overridden, ["delivery.priming.inject"]);
  });

  it("preset_unknown_value_fails_closed", async () => {
    assert.equal(validateJsonSchema(memoryFabricConfigSchema, { preset: "unknown" }).ok, false);
    assert.equal(validateJsonSchema(memoryFabricConfigSchema, { preset: "conversational" }).ok, true);
    assert.equal(validateJsonSchema(memoryFabricConfigSchema, { preset: "coding" }).ok, true);
    assert.throws(
      () => resolveMemoryFabricConfig({ preset: "unknown" as "conversational" }),
      (error: unknown) =>
        error instanceof MemoryValidationError && /preset must be one of conversational, coding, agent/.test(error.message),
    );
    await assert.rejects(
      createAgent({
        model: { provider: "mock", model: "main" },
        packages: [
          mockProvider([[providerTextDelta("ok"), providerDone()]]),
          memorySystem({ ltm: { preset: "unknown" as "conversational" } }),
        ],
      }),
    );
  });

  it("preset_override_of_storage_class_emits_status_note", async () => {
    const config = resolveMemoryFabricConfig({ preset: "conversational", exchanges: false });
    assert.equal(config.exchanges.enabled, false, "explicit wins, even against the storage class");
    const agent = await createAgent({
      model: { provider: "mock", model: "main" },
      packages: [
        mockProvider([[providerTextDelta("ok"), providerDone()]]),
        memorySystem({ ltm: { preset: "conversational", exchanges: false } }),
      ],
    });
    const overrides = agent.inspect().statusNotes.filter((note) => /override preset conversational/.test(note.message));
    assert.equal(overrides.length, 1, "one note");
    assert.match(overrides[0]?.message ?? "", /explicit exchanges override/);
    assert.match(overrides[0]?.message ?? "", /exchange archive is overridden/);
    await agent.dispose();
  });

  it("preset_contract_no_write_path_model_call", async () => {
    const root = await tempRoot();
    const requests: ProviderRequest[] = [];
    const turn = [providerTextDelta("Noted."), providerDone()];
    const agent = await createAgent({
      model: { provider: "mock", model: "main" },
      packages: [
        mockProvider([turn, turn, turn], { onRequest: (request) => requests.push(request) }),
        memorySystem({ ltm: { preset: "conversational", tools: { root } } }),
      ],
      slots: { store: createMemorySessionStore() },
    });
    const session = await agent.session({ id: "preset-contract", create: true });
    for (const text of ["The launch is on Monday.", "The owner is Priya.", "The budget is small."]) await session.run(text);
    await agent.commands.run("memory:archive", {}, { session });
    assert.equal(requests.length, 3, "the agent's three turns are the only model calls: no decider or summariser ran");
    await session.close();
    await agent.dispose();
  });

  it("preset_contract_needs_no_embeddings_service", () => {
    const config = resolveMemoryFabricConfig({ preset: "conversational" });
    assert.equal(config.consolidate, undefined);
  });

  it("memory_status_reports_preset_and_revision", async () => {
    const root = await tempRoot();
    const agent = await createAgent({
      model: { provider: "mock", model: "main" },
      packages: [
        mockProvider([[providerTextDelta("ok"), providerDone()]]),
        memorySystem({ ltm: { preset: "conversational", tools: { root } } }),
      ],
      slots: { store: createMemorySessionStore() },
    });
    const session = await agent.session({ id: "preset-status", create: true });
    const status = (await agent.commands.run("memory:status", {}, { session })) as {
      preset?: string;
      presetRevision?: number;
      text: string;
    };
    assert.equal(status.preset, "conversational");
    assert.equal(status.presetRevision, CONVERSATIONAL_PRESET_REVISION);
    assert.match(status.text, new RegExp(`Preset conversational \\(revision ${CONVERSATIONAL_PRESET_REVISION}\\)`));
    const inspection = agent.inspect();
    assert.equal(
      (
        inspection.packages.find((entry) => entry.name === "@arnilo/prism-memory-system")?.config as
          | { ltm?: { preset?: string } }
          | undefined
      )?.ltm?.preset,
      "conversational",
    );
    assert.ok(
      inspection.statusNotes.some((note) => note.message.includes(`preset conversational revision ${CONVERSATIONAL_PRESET_REVISION}`)),
    );
    await session.close();
    await agent.dispose();
  });

  it("memory_status_omits_preset_when_none_is_named", async () => {
    const agent = await createAgent({
      model: { provider: "mock", model: "main" },
      packages: [mockProvider([[providerTextDelta("ok"), providerDone()]]), memorySystem({ ltm: {} })],
      slots: { store: createMemorySessionStore() },
    });
    const session = await agent.session({ id: "no-preset", create: true });
    const status = (await agent.commands.run("memory:status", {}, { session })) as Record<string, unknown>;
    assert.equal("preset" in status, false);
    await session.close();
    await agent.dispose();
  });
});

describe("the agent preset (plan 220.1 Task 12.2)", () => {
  it("agent_preset_is_the_measured_setup", () => {
    // Gate M-4.1's RT base (the conversational preset with step traces) plus the two lanes that gained over it:
    // conditioned responses (N1, sensitization as shipped) and cue-delivered procedures (N4).
    const preset = resolveMemoryFabricConfig({ preset: "agent" });
    const measured = resolveMemoryFabricConfig({
      preset: "conversational",
      exchanges: { steps: true },
      triggers: true,
      delivery: { procedures: true },
    });
    assert.deepEqual(withoutPreset(preset), withoutPreset(measured));
    assert.deepEqual(preset.preset, { name: "agent", revision: AGENT_PRESET_REVISION, overridden: [] });
    assert.notEqual(preset.triggers, false, "conditioned responses on");
    assert.notEqual(preset.sensitization, false, "sensitization as shipped");
    assert.notEqual(preset.delivery.procedures, false, "procedures delivered by cue");
    assert.equal(preset.lessons.nudge, false, "the lesson nudge stays off (N7)");
    assert.equal(
      preset.delivery.priming.rules === false ? "off" : preset.delivery.priming.rules.capture,
      "off",
      "rule capture stays off (N11)",
    );
    assert.equal(preset.delivery.priming.scope, false, "scope priming off (N5)");
    assert.equal(validateJsonSchema(memoryFabricConfigSchema, { preset: "agent" }).ok, true);
  });
});
