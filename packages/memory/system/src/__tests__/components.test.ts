/**
 * Plan 216 Task 6: the memory system's components (`stm`, `rehearsal`, `ltm`, `sleep`; working memory was removed by plan
 * 218.4), fail-closed composition,
 * the partial-use profiles, the `memory.system` service, and "a component that is off loads and registers nothing".
 */
import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type AgentEvent,
  createAgent,
  createMemorySessionStore,
  definePackage,
  type ModelProvider,
  PackageLoadError,
  type ProviderRequest,
  type SessionEntry,
  type SessionStore,
  validateJsonSchema,
} from "@arnilo/prism";
import { providerPackage } from "@arnilo/prism/provider-kit";
import { bindManifestInstance, providerDone, providerTextDelta } from "@arnilo/prism/testing";
import memoryCompaction from "@arnilo/prism-extensions/compaction";
import memorySystem, {
  MEMORY_LTM_SERVICE,
  MEMORY_SYSTEM_SERVICE,
  type MemorySystemConfig,
  MemorySystemError,
  type MemorySystemService,
  memorySystemConfigSchema,
  resolveMemorySystemComponents,
} from "../index.js";

const REPO_ROOT = fileURLToPath(new URL("../../../../../", import.meta.url));
const PACKAGE = "@arnilo/prism-memory-system";
const MODEL = { provider: "mock", model: "m" } as const;

async function loadError(config: MemorySystemConfig): Promise<PackageLoadError> {
  try {
    const agent = await createAgent({ model: MODEL, packages: [memorySystem(config)] });
    await agent.dispose();
  } catch (error) {
    assert.ok(error instanceof PackageLoadError, String(error));
    return error;
  }
  return assert.fail("expected createAgent to refuse the config");
}

/** Reads the services the memory system provides, once the agent has a session. */
function serviceProbe() {
  const seen: { system?: MemorySystemService; ltm?: unknown } = {};
  const probe = definePackage({
    name: "@test/memory-system-probe",
    version: "0.0.0",
    requires: { api: 3 },
    setup(prism) {
      prism.hooks.on("session.opened", () => {
        seen.system = prism.services.consume<MemorySystemService>(MEMORY_SYSTEM_SERVICE);
        seen.ltm = prism.services.consume(MEMORY_LTM_SERVICE);
      });
    },
  })();
  return { probe, seen };
}

describe("memory-system components", () => {
  it("component_dependencies_fail_closed_with_named_error", async () => {
    const cases: readonly [MemorySystemConfig, string, string][] = [
      [{ stm: false, rehearsal: {}, ltm: {} }, "rehearsal", "stm"],
      [{ rehearsal: {} }, "rehearsal", "ltm"],
      [{ sleep: {} }, "sleep", "ltm"],
    ];
    for (const [config, component, needs] of cases) {
      const error = await loadError(config);
      assert.equal(error.code, "setup_failed");
      assert.equal(error.package, PACKAGE);
      assert.match(error.message, new RegExp(`memory_system_component_missing: memory-system component "${component}" needs "${needs}"`));
      // The same check without an agent.
      assert.throws(
        () => resolveMemorySystemComponents(config),
        (thrown: unknown) => thrown instanceof MemorySystemError && thrown.code === "memory_system_component_missing",
      );
    }
    // Omitted components resolve instead of failing: rehearsal waits for stm and ltm (plan 218.4 Task 1 decision 7).
    assert.deepEqual(resolveMemorySystemComponents({}), { stm: true, rehearsal: false, ltm: false, sleep: false });
    assert.deepEqual(resolveMemorySystemComponents({ stm: false }), { stm: false, rehearsal: false, ltm: false, sleep: false });
    assert.deepEqual(resolveMemorySystemComponents({ ltm: {} }), { stm: true, rehearsal: true, ltm: true, sleep: false });
    assert.deepEqual(resolveMemorySystemComponents({ stm: false, ltm: {} }), { stm: false, rehearsal: false, ltm: true, sleep: false });
    assert.deepEqual(resolveMemorySystemComponents({ ltm: {}, rehearsal: false }), {
      stm: true,
      rehearsal: false,
      ltm: true,
      sleep: false,
    });
  });

  it("component_config_accepts_false_and_keeps_named_key_errors", () => {
    for (const component of ["stm", "rehearsal", "ltm", "sleep"])
      assert.ok(validateJsonSchema(memorySystemConfigSchema, { [component]: false }).ok, `${component}: false`);
    // Omitted, a component stays null (resolved by the components rule), not materialised from its fields' defaults.
    const defaults = validateJsonSchema(memorySystemConfigSchema, {});
    for (const component of ["stm", "rehearsal", "ltm", "sleep"])
      assert.equal((defaults.value as Record<string, unknown>)[component], null);
    for (const [config, path] of [
      [{ stm: { bogus: 1 } }, "/stm"],
      [{ sleep: { maxModelCalls: 40 } }, "/sleep"],
      [{ ltm: { bogus: 1 } }, "/ltm"],
      // Working memory was removed by plan 218.4: the key is unknown to the schema.
      [{ wm: {} }, "/"],
    ] as const) {
      const result = validateJsonSchema(memorySystemConfigSchema, config);
      assert.equal(result.ok, false);
      assert.ok(
        result.errors.some((error) => error.rule === "unknown_key" && error.path === path),
        JSON.stringify(result.errors),
      );
    }
    assert.equal(validateJsonSchema(memorySystemConfigSchema, { stm: true }).ok, false, "true is not a component value");
  });

  it("disabled_component_registers_nothing", async () => {
    // Every component off: no hook, tool, command, slot claim or capability. Only the memory.system service remains.
    const { probe, seen } = serviceProbe();
    const off = await createAgent({ model: MODEL, packages: [memorySystem({ stm: false }), probe] });
    try {
      const inspection = off.inspect();
      assert.deepEqual(
        inspection.tools.filter((tool) => tool.package === PACKAGE),
        [],
      );
      assert.deepEqual(
        inspection.commands.filter((command) => command.package === PACKAGE),
        [],
      );
      assert.deepEqual(
        Object.values(inspection.hooks).flatMap((hooks) => hooks.filter((hook) => hook.owner === PACKAGE)),
        [],
      );
      assert.equal(inspection.slots.compaction, "kernel");
      assert.deepEqual(inspection.packages.find((entry) => entry.name === PACKAGE)?.capabilities, []);
      await off.session({ id: "s", create: true });
      assert.equal(seen.ltm, undefined);
      assert.deepEqual(seen.system?.status().components, { stm: false, rehearsal: false, ltm: false, sleep: false });
    } finally {
      await off.dispose();
    }

    // stm: false beside another compaction package: no slot claim, so no conflict and no assignment needed.
    const beside = await createAgent({ model: MODEL, packages: [memorySystem({ stm: false, ltm: {} }), memoryCompaction()] });
    try {
      assert.equal(beside.inspect().slots.compaction, "@arnilo/prism-extensions/compaction");
      assert.ok(!beside.inspect().tools.some((tool) => tool.name === "recall"));
    } finally {
      await beside.dispose();
    }

    // ltm: false: no memory.* tool but the session tier's read-only memory.recall (plan 219 Task 4), and no memory.ltm
    // service.
    const session = serviceProbe();
    const noLtm = await createAgent({ model: MODEL, packages: [memorySystem({ ltm: false }), session.probe] });
    try {
      assert.deepEqual(
        noLtm
          .inspect()
          .tools.filter((tool) => tool.name.startsWith("memory."))
          .map((tool) => tool.name),
        ["memory.recall"],
      );
      await noLtm.session({ id: "s", create: true });
      assert.equal(session.seen.ltm, undefined);
      assert.ok(
        !noLtm
          .inspect()
          .packages.find((entry) => entry.name === PACKAGE)
          ?.capabilities.includes("credentials"),
      );
    } finally {
      await noLtm.dispose();
    }
  });

  it("sleep_not_yet_available_answers_named_error", async () => {
    const { probe, seen } = serviceProbe();
    const agent = await createAgent({ model: MODEL, packages: [memorySystem({ ltm: {} }), probe] });
    try {
      await agent.session({ id: "s", create: true });
      const service = seen.system;
      assert.ok(service);
      assert.deepEqual(service.status().components, { stm: true, rehearsal: true, ltm: true, sleep: false });
      // setScope answers since plan 218 Task 1 (session/__tests__/scope.test.ts); endEpisode and rehearse since plan 219
      // Task 2 (session/__tests__/rehearsal.test.ts). Only sleep waits for its plan.
      await assert.rejects(
        (service.sleep as (...args: readonly unknown[]) => Promise<unknown>)(),
        (error: unknown) => error instanceof MemorySystemError && error.code === "not_available_yet" && error.message.includes("plan 221"),
      );
    } finally {
      await agent.dispose();
    }
  });

  it("three_profiles_run_end_to_end_on_mock_provider", () => {
    const result = spawnSync(process.execPath, ["examples/memory-system.ts", "--json"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      timeout: 120_000,
    });
    assert.equal(result.status, 0, result.stderr);
    const reports = JSON.parse(result.stdout.trim().split("\n").at(-1) ?? "[]") as {
      profile: string;
      components: Record<string, boolean>;
      observations: number;
      dropped: number;
      facts: number;
      compactionOwner: string;
    }[];
    assert.deepEqual(reports.map((report) => report.profile).sort(), ["full", "ltm", "stm"]);
    const of = (profile: string) => {
      const report = reports.find((entry) => entry.profile === profile);
      assert.ok(report, profile);
      return report;
    };
    const enabled = (profile: string) =>
      Object.entries(of(profile).components)
        .filter(([, on]) => on)
        .map(([name]) => name);
    assert.deepEqual(enabled("ltm"), ["ltm"]);
    assert.deepEqual(enabled("stm"), ["stm"]);
    assert.deepEqual(enabled("full"), ["stm", "rehearsal", "ltm", "sleep"]);
    // The example asserts each profile's surface itself; these are the outcomes that make each profile work.
    const [ltm, stm, full] = ["ltm", "stm", "full"].map(of);
    assert.equal(ltm?.facts, 1);
    assert.equal(ltm?.observations, 0);
    assert.ok(stm && stm.observations > 0 && stm.dropped === 0);
    assert.ok(full && full.observations > 0 && full.dropped > 0 && full.facts === 1);
  });
});

/** Runs `script` in a fresh process and returns which watched modules it loaded. */
function loadedModules(config: MemorySystemConfig): { session: string[]; ltm: string[]; pg: boolean } {
  const script = `
    const { createAgent } = await import("@arnilo/prism");
    const memorySystem = (await import("@arnilo/prism-memory-system")).default;
    const agent = await createAgent({ model: { provider: "mock", model: "m" }, packages: [memorySystem(${JSON.stringify(config)})] });
    await (await agent.session({ id: "s", create: true })).close();
    await agent.dispose();
    const keys = Object.keys(require.cache ?? {});
    const SESSION = /memory\\/system\\/src\\/session\\/(setup|flush|compactor|commands|recall-tool|context-cache|workers\\/)/;
    const LTM = /memory\\/system\\/src\\/ltm\\/index\\.ts$|memory\\/core\\/src\\/postgres\\/index\\.ts$/;
    console.log(JSON.stringify({
      session: keys.filter((key) => SESSION.test(key)),
      ltm: keys.filter((key) => LTM.test(key)),
      pg: keys.some((key) => key.includes("node_modules/pg/")),
    }));`;
  const result = spawnSync(process.execPath, ["-e", script], { cwd: REPO_ROOT, encoding: "utf8", timeout: 60_000 });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout.trim().split("\n").at(-1) ?? "{}");
}

describe("memory-system loads only listed components", () => {
  it("ltm_only_profile_loads_no_session_code", () => {
    const ltmOnly = loadedModules({ stm: false, ltm: {} });
    assert.deepEqual(ltmOnly.session, [], "no session-tier runtime module is loaded");
    assert.ok(
      ltmOnly.ltm.some((key) => key.endsWith("ltm/index.ts")),
      "the probe sees long-term memory's setup",
    );
    // The probe can observe session code once the component is on.
    assert.ok(loadedModules({ ltm: {} }).session.some((key) => key.includes("session/setup")));
  });

  it("stm_only_profile_loads_no_ltm_store_driver", () => {
    const stmOnly = loadedModules({ stm: {} });
    assert.deepEqual(stmOnly.ltm, [], "no long-term memory setup or store driver module is loaded");
    assert.equal(stmOnly.pg, false);
    assert.ok(
      stmOnly.session.some((key) => key.includes("session/setup")),
      "the probe sees the session tiers",
    );
  });
});

/** Wraps a `SessionStore` and records every appended entry for STM vs LTM separation checks. */
function spyingStore(inner: SessionStore = createMemorySessionStore()): {
  readonly store: SessionStore;
  readonly appended: SessionEntry[];
} {
  const appended: SessionEntry[] = [];
  const store: SessionStore = {
    ...inner,
    async append(entry, options) {
      appended.push(entry);
      return inner.append(entry, options);
    },
    ...(inner.appendMany
      ? {
          async appendMany(entries, options) {
            appended.push(...entries);
            return inner.appendMany?.(entries, options);
          },
        }
      : {}),
  };
  return { store, appended };
}

const LTM_ONLY_TOOLS = new Set(["memory.insert", "memory.replace", "memory.forget", "memory.read", "memory.view"]);
const LTM_ONLY_COMMANDS = new Set([
  "memory",
  "memory:status",
  "memory:reindex",
  "memory:export",
  "memory:import",
  "memory:archive",
  "memory:maintain",
  "memory:share",
  "memory:lifecycle",
  "memory:skills:propose",
]);
const REHEARSAL_WORKER_TOOLS = new Set(["write_note", "write_episode", "judge", "skip", "strengthen", "correct", "flag"]);
const STM_WORKER_TOOLS = new Set(["record_event", "record_task_state"]);

function classifyRequest(request: ProviderRequest): "main" | "stm" | "rehearsal_or_ltm" {
  const toolNames = (request.tools ?? []).map((tool) => tool.name);
  if (toolNames.some((name) => REHEARSAL_WORKER_TOOLS.has(name))) return "rehearsal_or_ltm";
  if (toolNames.some((name) => STM_WORKER_TOOLS.has(name))) return "stm";
  return "main";
}

function spyProvider(requests: ProviderRequest[]): ModelProvider {
  return {
    id: "mock",
    async *generate(request) {
      requests.push(request);
      yield providerTextDelta("acknowledged");
      yield providerDone();
    },
  };
}

function collectEvents(agent: { subscribe(): AsyncIterable<AgentEvent> }, out: AgentEvent[]): Promise<void> {
  return (async () => {
    for await (const event of agent.subscribe()) out.push(event);
  })();
}

describe("session memory defaults and explicit opt-in (plan 260.1 Task 6)", () => {
  it("defaults_do_no_ltm_io", async () => {
    const model = { provider: "mock", model: "m", limits: { contextWindow: 64_000, maxOutputTokens: 0 } } as const;

    // 1. Toggle-off defaults (both omitted LTM and explicit `ltm: false`): zero extra model calls, background workers,
    // ledger writes, or LTM activity across startup, turns, resume, and disposal.
    for (const cfg of [{}, { ltm: false }] as readonly MemorySystemConfig[]) {
      const requests: ProviderRequest[] = [];
      const events: AgentEvent[] = [];
      const { store, appended } = spyingStore();
      const { probe, seen } = serviceProbe();
      const first = await createAgent({
        model,
        slots: { store },
        packages: [providerPackage("mock-spy", [spyProvider(requests)]), memorySystem(cfg), probe],
      });
      const firstEvents = collectEvents(first, events);
      try {
        const inspect = first.inspect();
        assert.equal(inspect.slots.compaction, PACKAGE);
        assert.deepEqual(
          inspect.tools.filter((tool) => tool.name.startsWith("memory.")).map((tool) => tool.name),
          ["memory.recall"],
        );
        assert.deepEqual(
          inspect.tools.filter((tool) => LTM_ONLY_TOOLS.has(tool.name)),
          [],
        );
        assert.deepEqual(
          inspect.commands.filter((command) => LTM_ONLY_COMMANDS.has(command.name)),
          [],
        );
        assert.deepEqual(
          (inspect.hooks["tool.call"] ?? []).filter((hook) => hook.owner === PACKAGE),
          [],
          "no trigger/sensitization tool.call hook when LTM is off",
        );
        assert.ok(
          !inspect.packages.find((entry) => entry.name === PACKAGE)?.capabilities.includes("credentials"),
          "no credentials capability without LTM",
        );
        const session = await first.session({ id: "s-off", create: true });
        assert.equal(seen.ltm, undefined);
        assert.deepEqual(seen.system?.status().components, { stm: true, rehearsal: false, ltm: false, sleep: false });
        await session.run("Always run bun test before pushing and never force-push without my approval.");
        await session.run("My favourite colour is cerulean.");
        await session.close();
      } finally {
        await first.dispose();
        await firstEvents;
      }

      const requestsAfterFirstDispose = requests.length;
      assert.equal(requestsAfterFirstDispose, 2, `toggle-off ${JSON.stringify(cfg)} makes zero extra model calls`);

      // Resume on a fresh agent over the same store and dispose.
      const second = await createAgent({
        model,
        slots: { store },
        packages: [providerPackage("mock-spy", [spyProvider(requests)]), memorySystem(cfg)],
      });
      const secondEvents = collectEvents(second, events);
      try {
        const resumed = await second.session({ id: "s-off" });
        assert.equal(requests.length, requestsAfterFirstDispose, "resume makes zero model calls");
        await resumed.run("follow-up after resume");
        await resumed.close();
      } finally {
        await second.dispose();
        await secondEvents;
      }

      assert.equal(requests.length, 3, "exact 1:1 main-turn requests; dispose adds zero calls");
      assert.deepEqual(requests.map(classifyRequest), ["main", "main", "main"]);
      assert.equal(
        events.some(
          (event) =>
            event.type === "background.started" ||
            event.type === "background.completed" ||
            (event.type === "package.event" && event.name === "memory.rehearsal.completed"),
        ),
        false,
        "no background worker or rehearsal pass on toggle-off default",
      );
      for (const request of requests) {
        const fabricBlocks = (request.context ?? []).filter((block) => block.id?.startsWith("fabric-"));
        assert.deepEqual(fabricBlocks, [], "no LTM fabric context blocks");
      }
      assert.equal(
        appended.some((entry) => entry.kind === "package_state" && (entry.data as { key: string }).key === "memory.session.ledger"),
        false,
        "toggle-off writes no ledger entries",
      );
    }

    // 2. Session-memory-on defaults (`enabled: true` with omitted LTM and `ltm: false`): normal STM recording and
    // session compaction work, while LTM, Rehearsal, Sleep, Triggers, Procedures, Skills, Priming, and Archive stay off.
    for (const cfg of [
      { enabled: true, stm: { triggerTokens: 10_000 } },
      { enabled: true, ltm: false, stm: { triggerTokens: 10_000 } },
    ] as readonly MemorySystemConfig[]) {
      const root = mkdtempSync(join(tmpdir(), "prism-mem-default-"));
      try {
        const requests: ProviderRequest[] = [];
        const events: AgentEvent[] = [];
        const { store, appended } = spyingStore();
        const { probe, seen } = serviceProbe();
        const first = await createAgent({
          model,
          slots: { store },
          packages: [providerPackage("mock-spy", [spyProvider(requests)]), memorySystem(cfg), probe],
        });
        const firstEvents = collectEvents(first, events);
        try {
          const session = await first.session({ id: "s-stm", create: true });
          assert.equal(seen.ltm, undefined);
          assert.deepEqual(seen.system?.status().components, { stm: true, rehearsal: false, ltm: false, sleep: false });

          await session.run("Always run bun test before pushing and never force-push without my approval.");
          await session.run("Remember that canary rollouts go first on staging deploys.");

          // Session compaction works with omitted / false LTM (no LTM store, no Rehearsal).
          const compactResult = await session.compact();
          assert.ok(compactResult.summary.length > 0, "session compaction renders a summary without LTM");

          // Rehearsal and Sleep remain unavailable.
          const rehearseCmd = (await first.commands.run("memory:rehearse", {}, { session })) as {
            ok: boolean;
            reason?: string;
          };
          assert.equal(rehearseCmd.ok, false);
          assert.equal(rehearseCmd.reason, "component_off");
          assert.ok(seen.system, "memory.system service is provided");
          const systemService = seen.system;
          await assert.rejects(
            () => systemService.sleep(),
            (error: unknown) => error instanceof MemorySystemError && error.code === "not_available_yet",
          );

          await session.close();
        } finally {
          const requestsBeforeDispose = requests.length;
          await first.dispose();
          await firstEvents;
          assert.equal(requests.length, requestsBeforeDispose, "dispose makes zero model calls when LTM/rehearsal are off");
        }

        const requestsBeforeResume = requests.length;
        const second = await createAgent({
          model,
          slots: { store },
          packages: [providerPackage("mock-spy", [spyProvider(requests)]), memorySystem(cfg)],
        });
        const secondEvents = collectEvents(second, events);
        try {
          const resumed = await second.session({ id: "s-stm" });
          assert.equal(requests.length, requestsBeforeResume, "resume makes zero model calls");
          const status = (await second.commands.run("memory:session:status", {}, { session: resumed })) as {
            enabled: boolean;
            rehearsal: { enabled: boolean; passes: number };
          };
          assert.equal(status.enabled, true);
          assert.equal(status.rehearsal.enabled, false);
          assert.equal(status.rehearsal.passes, 0);
          await resumed.run("status check after resume");
          await resumed.close();
        } finally {
          const beforeSecondDispose = requests.length;
          await second.dispose();
          await secondEvents;
          assert.equal(requests.length, beforeSecondDispose, "second dispose makes zero model calls");
        }

        // Separate normal STM activity from LTM: zero rehearsal/LTM worker calls, zero fabric context blocks,
        // zero rehearsal events, and zero LTM/rehearsal/archive state entries or disk writes.
        const kinds = requests.map(classifyRequest);
        assert.equal(kinds.filter((kind) => kind === "main").length, 3, "exact 3 main turns");
        assert.equal(kinds.filter((kind) => kind === "rehearsal_or_ltm").length, 0, "zero rehearsal or LTM model calls");
        for (const request of requests) {
          const fabricBlocks = (request.context ?? []).filter((block) => block.id?.startsWith("fabric-"));
          assert.deepEqual(fabricBlocks, [], "no fabric-* LTM context blocks");
        }
        assert.equal(
          events.some((event) => event.type === "package.event" && event.name === "memory.rehearsal.completed"),
          false,
          "no memory.rehearsal.completed event",
        );
        for (const event of events) {
          if (event.type === "background.started" || event.type === "background.completed") {
            assert.equal(event.name, "memory.session.observe");
          }
        }
        const states = appended
          .filter((entry) => entry.kind === "package_state")
          .map((entry) => entry.data as { package: string; key: string; value: { type?: string } });
        assert.ok(
          states.some((state) => state.key === "memory.session.ledger"),
          "STM writes its ledger",
        );
        for (const state of states) {
          assert.equal(state.package, PACKAGE);
          assert.ok(state.key === "memory.session" || state.key === "memory.session.ledger", `unexpected state key: ${state.key}`);
          assert.notEqual(state.value.type, "memory.session.rehearsal.recorded");
          assert.notEqual(state.value.type, "memory.session.notes.recalled");
        }
        assert.ok(
          appended.some((entry) => entry.kind === "compaction"),
          "session compaction entry was written",
        );
        assert.deepEqual(readdirSync(root), [], "no LTM directory or persisted note files created");
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
  });

  it("ltm_authority_key_refused_from_project_manifest", async () => {
    const root = mkdtempSync(join(tmpdir(), "prism-mem-auth-"));
    try {
      const def = memorySystem().definition;
      // Project manifest setting `ltm` (even `false` or a preset) fails closed with `config_scope_denied` before setup.
      for (const projectConfig of [{ ltm: { preset: "coding", tools: { root } } }, { ltm: false }] as const) {
        const projectInstance = bindManifestInstance(def, projectConfig, {
          optional: false,
          source: { kind: "manifest", scope: "project", scopes: { ltm: "project" } },
        });
        await assert.rejects(
          createAgent({ model: MODEL, packages: [projectInstance] }),
          (error: unknown) => error instanceof PackageLoadError && error.code === "config_scope_denied" && error.path === "/ltm",
        );
      }
      assert.deepEqual(readdirSync(root), [], "refused project manifest wrote nothing to the LTM root");

      // User-scope manifest opt-in is accepted and provides the LTM service and tools.
      const { probe, seen } = serviceProbe();
      const userInstance = bindManifestInstance(
        def,
        { ltm: { preset: "conversational", tools: { root } } },
        { optional: false, source: { kind: "manifest", scope: "user", scopes: { ltm: "user" } } },
      );
      const agent = await createAgent({ model: MODEL, packages: [userInstance, probe] });
      try {
        await agent.session({ id: "s-user", create: true });
        assert.notEqual(seen.ltm, undefined, "user-scope opt-in initializes memory.ltm");
        assert.ok(agent.inspect().tools.some((tool) => tool.name === "memory.insert"));
        assert.ok(agent.inspect().tools.some((tool) => tool.name === "memory.recall"));
      } finally {
        await agent.dispose();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("0.16.1 defaults (plan 260.2 Task 8)", () => {
  it("ltm_off_by_default_016_1", async () => {
    const off = { stm: true, rehearsal: false, ltm: false, sleep: false };
    // `{}` and the new top-level `sources` key resolve the same components as 0.16.0: STM only, LTM off.
    assert.deepEqual(resolveMemorySystemComponents({}), off);
    assert.deepEqual(resolveMemorySystemComponents({ sources: {} }), off);
    assert.deepEqual(resolveMemorySystemComponents({ sources: { maxLinks: 4 } }), off);
    for (const config of [{}, { sources: {} }] as readonly MemorySystemConfig[]) {
      const { probe, seen } = serviceProbe();
      const agent = await createAgent({ model: MODEL, packages: [memorySystem(config), probe] });
      try {
        // STM stays the default compaction system; no LTM tool, command or service.
        assert.equal(agent.inspect().slots.compaction, PACKAGE);
        assert.deepEqual(
          agent
            .inspect()
            .tools.filter((tool) => tool.name.startsWith("memory."))
            .map((tool) => tool.name),
          ["memory.recall"],
        );
        await agent.session({ id: "s-016-1", create: true });
        assert.equal(seen.ltm, undefined);
        assert.deepEqual(seen.system?.status().components, off);
      } finally {
        await agent.dispose();
      }
    }
  });
});
