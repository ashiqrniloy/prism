import { test } from "bun:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AgentEvent, createAgent, PackageLoadError, type ProviderRequest } from "@arnilo/prism";
import { bindManifestInstance, mockProvider, providerDone, providerTextDelta } from "@arnilo/prism/testing";
import memorySystem from "@arnilo/prism-memory-system";
import { createCodingWorker } from "../host/coding.js";
import type { HostConfig } from "../host/config.js";
import { loadHostConfig } from "../host/config.js";
import { createOrchestrator } from "../host/orchestrator.js";
import { createResearchWorker } from "../host/research.js";
import { conversationalMemory, MEMORY_FACT } from "../scenarios/conversational-memory.js";
import { ontologyMemory } from "../scenarios/ontology-memory.js";

const MODEL = { provider: "mock", model: "m", limits: { contextWindow: 64_000, maxOutputTokens: 0 } };

function config(root: string): HostConfig {
  return {
    models: { orchestrator: MODEL, coding: MODEL, research: MODEL },
    storePath: join(root, "sessions.db"),
    workspace: join(root, "workspace"),
    approval: "ask",
    web: { backend: "obscura" },
  };
}

test("conversational_memory_scenario_recalls_across_sessions_and_forgets", async () => {
  const root = mkdtempSync(join(tmpdir(), "pa-memory-"));
  mkdirSync(join(root, "workspace"));
  try {
    const result = await conversationalMemory(config(root));
    assert.match(result.recalled, new RegExp(MEMORY_FACT), "session B's recall must return the archived exchange");
    assert.equal(result.forgetFound, true, "memory.forget must delete the exchange note");
    // The abstention line names the searched terms by contract (`no matching memory for: <terms>; scopes: <levels>; archive: …`),
    // so the query term appears in its text. Leakage is judged from the structured hits, not the echoed query.
    assert.deepEqual(result.afterForgetHitIds, [], "the fourth session's recall returns zero hits");
    assert.notEqual(result.forgottenId, "", "session B recalled a structured hit to forget");
    assert.match(
      result.afterForget,
      new RegExp(`^mode=lookup \\(inferred\\)\nconfidence=none\nno matching memory for: ${MEMORY_FACT}; scopes: `),
      "the fourth session abstains",
    );
    assert.doesNotMatch(result.afterForget, /favourite colour is/, "the forgotten exchange's text is not recalled");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// Plan 240 Task 7: the memory bundle left the experimental line at 0.14.0; the knowledge bundle stays on it.
const EXPERIMENTAL = ["@arnilo/prism-knowledge/wiki", "@arnilo/prism-knowledge/rag"];

test("reference_host_default_loads_no_experimental_package", async () => {
  const root = mkdtempSync(join(tmpdir(), "pa-memory-default-"));
  mkdirSync(join(root, "workspace"));
  try {
    const provider = mockProvider([[providerDone()]]);
    const cfg = config(root);
    const coding = await createCodingWorker(cfg, { packages: [provider] });
    const research = await createResearchWorker(cfg, { packages: [provider] });
    const orchestrator = await createOrchestrator(cfg, { packages: [provider] });
    try {
      for (const agent of [coding, research, orchestrator]) {
        const names = agent.inspect().packages.map((entry) => entry.name);
        assert.deepEqual(
          names.filter((name) => EXPERIMENTAL.includes(name)),
          [],
          "a default agent loads no experimental package",
        );
      }
      // Plan 240 Task 6: session memory is the workers' default compaction system; LLM compaction is the opt-in.
      for (const agent of [coding, research]) {
        const names = agent.inspect().packages.map((entry) => entry.name);
        assert.equal(names.includes("@arnilo/prism-memory-system"), true, "session memory is listed by default");
        assert.equal(names.includes("@arnilo/prism-extensions/compaction"), false, "LLM compaction is the opt-in");
        assert.equal(agent.inspect().slots.compaction, "@arnilo/prism-memory-system");
        const memory = agent.inspect().packages.find((entry) => entry.name === "@arnilo/prism-memory-system");
        const memoryConfig = memory?.config as { enabled?: boolean; ltm?: unknown } | undefined;
        assert.equal(memoryConfig?.enabled, true, "every session is on");
        assert.equal(memoryConfig?.ltm ?? null, null, "no long-term memory without the memory opt-in");
      }
      assert.equal(
        orchestrator.inspect().packages.some((entry) => entry.name === "@arnilo/prism-memory-system"),
        false,
        "the orchestrator keeps the kernel default compactor",
      );
    } finally {
      await Promise.all([coding.dispose(), research.dispose(), orchestrator.dispose()]);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("reference_host_memory_opt_in_loads_the_memory_system_with_ltm", async () => {
  const root = mkdtempSync(join(tmpdir(), "pa-memory-optin-"));
  mkdirSync(join(root, "workspace"));
  try {
    const provider = mockProvider([[providerDone()]]);
    const coding = await createCodingWorker({ ...config(root), memory: "coding" }, { packages: [provider] });
    const research = await createResearchWorker({ ...config(root), memory: "conversational" }, { packages: [provider] });
    try {
      for (const agent of [coding, research]) {
        const names = agent.inspect().packages.map((entry) => entry.name);
        assert.equal(names.includes("@arnilo/prism-memory-system"), true);
        const memory = agent.inspect().packages.find((entry) => entry.name === "@arnilo/prism-memory-system");
        const memoryConfig = memory?.config as { ltm?: unknown; rehearsal?: unknown } | undefined;
        assert.notEqual(memoryConfig?.ltm ?? null, null, "the memory opt-in configures ltm");
        // Plan 218.4 Task 4 (owner 2026-11-29): rehearsal stays off on the reference host until memory beyond the session is worked on.
        assert.equal(memoryConfig?.rehearsal, false, "the memory opt-in turns rehearsal off");
        // Plan 240 Task 6: the opt-in adds long-term memory to the default session memory (STM).
        assert.ok(
          agent.inspect().tools.some((tool) => tool.name === "memory.recall"),
          "ltm's tools",
        );
        assert.ok(
          agent.inspect().commands.some((command) => command.name === "memory:session"),
          "the session tiers' toggle",
        );
        // Session memory is the workers' default compaction system, so the memory system claims the slot (plan 240 Task 6).
        assert.deepEqual([...(memory?.capabilities ?? [])].sort(), [
          "background",
          "credentials",
          "host-ui",
          "models",
          "session-state",
          "slot:compaction",
        ]);
        assert.equal(names.includes("@arnilo/prism-extensions/compaction"), false, "one compaction system per agent");
      }
      assert.equal(
        research.inspect().packages.some((entry) => entry.name === "@arnilo/prism-knowledge/rag"),
        false,
        "rag needs embeddings",
      );
    } finally {
      await coding.dispose();
      await research.dispose();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("research_worker_loads_memory_rag_only_with_embeddings", async () => {
  const root = mkdtempSync(join(tmpdir(), "pa-memory-rag-"));
  mkdirSync(join(root, "workspace"));
  try {
    const provider = mockProvider([[providerDone()]]);
    const research = await createResearchWorker(
      { ...config(root), embeddings: { model: "mock/embed" }, compaction: "llm" },
      { packages: [provider] },
    );
    try {
      const names = research.inspect().packages.map((entry) => entry.name);
      assert.equal(names.includes("@arnilo/prism-knowledge/rag"), true);
      assert.equal(names.includes("@arnilo/prism-memory-system"), false);
    } finally {
      await research.dispose();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("memory_option_rejects_unknown_value", async () => {
  const root = mkdtempSync(join(tmpdir(), "pa-memory-config-"));
  const path = join(root, "prism-agent.json");
  try {
    writeFileSync(
      path,
      JSON.stringify({
        models: { orchestrator: MODEL, coding: MODEL, research: MODEL },
        storePath: join(root, "sessions.db"),
        workspace: join(root, "workspace"),
        approval: "ask",
        web: { backend: "obscura" },
        memory: "unknown",
      }),
    );
    await assert.rejects(() => loadHostConfig(path), /memory must be conversational or coding/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("memory_option_accepts_coding", async () => {
  const root = mkdtempSync(join(tmpdir(), "pa-memory-config-"));
  const path = join(root, "prism-agent.json");
  try {
    writeFileSync(
      path,
      JSON.stringify({
        models: { orchestrator: MODEL, coding: MODEL, research: MODEL },
        storePath: join(root, "sessions.db"),
        workspace: join(root, "workspace"),
        approval: "ask",
        web: { backend: "obscura" },
        memory: "coding",
      }),
    );
    assert.equal((await loadHostConfig(path)).memory, "coding");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("reference_host_ontology_option_recalls_concept_across_sessions", async () => {
  const root = mkdtempSync(join(tmpdir(), "pa-ontology-"));
  mkdirSync(join(root, "workspace"));
  try {
    const result = await ontologyMemory(config(root));
    assert.equal(result.concepts, 1, "the pass writes one concept on the config-selected model");
    assert.equal(result.claims.length, 3);
    const first = result.recalled.split("\n").find((line) => /^\[?[0-9a-f]{12}\]? /.test(line)) ?? "";
    assert.match(first, /concept payments/, "wiki.search returns the concept with the ids its claims cite");
    assert.equal(result.claimsAfterForget.length, 2, "forgetting a cited note removes its claim");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("reference_host_ontology_off_by_default", async () => {
  const root = mkdtempSync(join(tmpdir(), "pa-ontology-default-"));
  mkdirSync(join(root, "workspace"));
  try {
    const provider = mockProvider([[providerDone()]]);
    const names = async (cfg: HostConfig) => {
      const coding = await createCodingWorker(cfg, { packages: [provider] });
      const research = await createResearchWorker(cfg, { packages: [provider] });
      try {
        return [coding, research].map((agent) => agent.inspect().packages.map((entry) => entry.name));
      } finally {
        await coding.dispose();
        await research.dispose();
      }
    };
    for (const list of await names({ ...config(root), memory: "coding" })) {
      assert.equal(list.includes("@arnilo/prism-memory-system"), true);
      assert.equal(list.includes("@arnilo/prism-knowledge/wiki"), false, "memory alone never adds the ontology tier");
    }
    for (const list of await names({ ...config(root), memory: "coding", ontology: true })) {
      assert.equal(list.includes("@arnilo/prism-knowledge/wiki"), true, "ontology: true adds the wiki beside long-term memory");
    }
    // The wiki runs without memory on its own sources (plan 216 Task 3).
    for (const list of await names({ ...config(root), ontology: true, compaction: "llm" })) {
      assert.equal(list.includes("@arnilo/prism-knowledge/wiki"), true);
      assert.equal(list.includes("@arnilo/prism-memory-system"), false);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("ontology_option_is_validated_in_the_config_file", async () => {
  const root = mkdtempSync(join(tmpdir(), "pa-ontology-config-"));
  const path = join(root, "prism-agent.json");
  const base = {
    models: { orchestrator: MODEL, coding: MODEL, research: MODEL },
    storePath: join(root, "sessions.db"),
    workspace: join(root, "workspace"),
    approval: "ask",
    web: { backend: "obscura" },
  };
  const load = (extra: object) => {
    writeFileSync(path, JSON.stringify({ ...base, ...extra }));
    return loadHostConfig(path);
  };
  try {
    assert.equal((await load({ memory: "coding", ontology: true, ontologyModel: "openai/gpt-5-mini" })).ontology, true);
    assert.equal((await load({ memory: "coding" })).ontology, undefined);
    assert.equal((await load({ ontology: true })).ontology, true, "the wiki needs no memory");
    await assert.rejects(() => load({ memory: "coding", ontology: "yes" }), /ontology must be a boolean/);
    await assert.rejects(() => load({ memory: "coding", ontologyModel: "openai/gpt-5-mini" }), /ontologyModel needs ontology/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("compaction_option_picks_one_system_and_defaults_to_session_memory", async () => {
  const root = mkdtempSync(join(tmpdir(), "pa-compaction-config-"));
  const path = join(root, "prism-agent.json");
  const write = (extra: Record<string, unknown>) =>
    writeFileSync(
      path,
      JSON.stringify({
        models: { orchestrator: MODEL, coding: MODEL, research: MODEL },
        storePath: join(root, "sessions.db"),
        workspace: join(root, "workspace"),
        approval: "ask",
        web: { backend: "obscura" },
        ...extra,
      }),
    );
  try {
    write({ compaction: "fold" });
    await assert.rejects(() => loadHostConfig(path), /compaction must be llm or session-memory/);
    // Plan 240 Task 6: session memory needs no long-term memory opt-in.
    write({ compaction: "session-memory" });
    assert.equal((await loadHostConfig(path)).compaction, "session-memory");
    write({ compaction: "llm" });
    assert.equal((await loadHostConfig(path)).compaction, "llm");
    write({ memory: "conversational" });
    assert.equal((await loadHostConfig(path)).compaction, undefined, "unset means session memory");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("reference_host_llm_compaction_is_opt_in", async () => {
  // Plan 240 Task 6: `compaction: "llm"` replaces session memory with LLM compaction; one compaction system per agent.
  const root = mkdtempSync(join(tmpdir(), "pa-llm-optin-"));
  mkdirSync(join(root, "workspace"));
  try {
    const provider = mockProvider([[providerDone()]]);
    const coding = await createCodingWorker({ ...config(root), compaction: "llm" }, { packages: [provider] });
    const research = await createResearchWorker({ ...config(root), compaction: "llm" }, { packages: [provider] });
    try {
      for (const agent of [coding, research]) {
        const names = agent.inspect().packages.map((entry) => entry.name);
        assert.equal(names.includes("@arnilo/prism-extensions/compaction"), true);
        assert.equal(names.includes("@arnilo/prism-memory-system"), false, "no memory opt-in: no memory package");
        assert.equal(agent.inspect().slots.compaction, "@arnilo/prism-extensions/compaction");
      }
    } finally {
      await coding.dispose();
      await research.dispose();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("host_memory_opt_in_is_explicit", async () => {
  // 1. Default reference-host workers (no `memory`, no `compaction`) compact with session memory and perform zero LTM
  // writes, zero rehearsal/LTM model calls, and zero experimental activations across turns, compaction, resume, and dispose.
  const defaultRoot = mkdtempSync(join(tmpdir(), "pa-memory-explicit-default-"));
  mkdirSync(join(defaultRoot, "workspace"));
  try {
    const cfg = config(defaultRoot);
    const memoryDir = join(defaultRoot, "memory");
    const wikiDir = join(defaultRoot, "workspace", ".prism", "wiki");
    const skillsDir = join(defaultRoot, "workspace", ".prism", "skills");

    for (const [label, create] of [
      ["coding", createCodingWorker],
      ["research", createResearchWorker],
    ] as const) {
      const requests: ProviderRequest[] = [];
      const events: AgentEvent[] = [];
      const script = [
        [providerTextDelta("understood"), providerDone()],
        [providerTextDelta("noted"), providerDone()],
        [providerTextDelta("covered"), providerDone()],
        [providerTextDelta("still here"), providerDone()],
      ];
      const first = await create(cfg, {
        packages: [mockProvider(script, { onRequest: (request) => requests.push(request) })],
      });
      const firstEvents = (async () => {
        for await (const event of first.subscribe()) events.push(event);
      })();
      try {
        const inspect = first.inspect();
        assert.equal(inspect.slots.compaction, "@arnilo/prism-memory-system", `${label} defaults to session compaction`);
        assert.deepEqual(
          inspect.tools.filter((tool) => tool.name.startsWith("memory.")).map((tool) => tool.name),
          ["memory.recall"],
          `${label} default registers only session-tier memory.recall`,
        );
        assert.equal(
          inspect.tools.some((tool) => tool.name.startsWith("wiki.") || tool.name === "rag_search"),
          false,
          `${label} default exposes no experimental knowledge tools`,
        );
        assert.equal(
          inspect.packages.some((entry) => entry.name === "@prism-agent/skill-graduation"),
          false,
          `${label} default does not activate skill graduation`,
        );

        const session = await first.session({ id: `default-${label}`, create: true });
        await session.run("From now on always run bun test before pushing; my favourite colour is cerulean.");
        await session.run("Remember that canary rollouts go first on staging deploys.");
        const compacted = await session.compact();
        assert.ok(compacted.summary.length > 0, `${label} session compaction works without LTM`);
        await session.close();
      } finally {
        const beforeDispose = requests.length;
        await first.dispose();
        await firstEvents;
        assert.equal(requests.length, beforeDispose, `${label} dispose triggers no LTM/rehearsal model call`);
      }

      // Resume over the same SQLite store and dispose.
      const beforeResume = requests.length;
      const resumedWorker = await create(cfg, {
        packages: [mockProvider([[providerTextDelta("resumed"), providerDone()]], { onRequest: (request) => requests.push(request) })],
      });
      const resumedEvents = (async () => {
        for await (const event of resumedWorker.subscribe()) events.push(event);
      })();
      try {
        const resumed = await resumedWorker.session({ id: `default-${label}` });
        assert.equal(requests.length, beforeResume, `${label} resume triggers no extra model call`);
        await resumed.run("continue after resume");
        await resumed.close();
      } finally {
        const beforeSecondDispose = requests.length;
        await resumedWorker.dispose();
        await resumedEvents;
        assert.equal(requests.length, beforeSecondDispose, `${label} second dispose triggers no model call`);
      }

      for (const request of requests) {
        const fabricBlocks = (request.context ?? []).filter((block) => block.id?.startsWith("fabric-"));
        assert.deepEqual(fabricBlocks, [], `${label} default injects no fabric-* blocks`);
        const tools = (request.tools ?? []).map((tool) => tool.name);
        assert.equal(
          tools.some((name) => name === "write_note" || name === "write_episode" || name === "judge"),
          false,
          `${label} default never invokes rehearsal worker tools`,
        );
      }
      assert.equal(
        events.some((event) => event.type === "package.event" && event.name === "memory.rehearsal.completed"),
        false,
        `${label} default emits no rehearsal event`,
      );
      assert.equal(existsSync(memoryDir), false, `${label} default never creates an LTM store directory`);
      assert.equal(existsSync(wikiDir), false, `${label} default never creates a wiki directory`);
      assert.equal(existsSync(skillsDir), false, `${label} default never creates a graduated skills directory`);
    }
  } finally {
    rmSync(defaultRoot, { recursive: true, force: true });
  }

  // 2. Explicit preset opt-in activates LTM while preserving the reference host's explicit `rehearsal: false` override.
  const optInRoot = mkdtempSync(join(tmpdir(), "pa-memory-explicit-optin-"));
  mkdirSync(join(optInRoot, "workspace"));
  try {
    const coding = await createCodingWorker(
      { ...config(optInRoot), memory: "coding" },
      { packages: [mockProvider([[providerTextDelta("saved"), providerDone()]])] },
    );
    try {
      const inspect = coding.inspect();
      const memPkg = inspect.packages.find((entry) => entry.name === "@arnilo/prism-memory-system");
      const memCfg = memPkg?.config as { ltm?: { preset?: string }; rehearsal?: unknown } | undefined;
      assert.equal(memCfg?.ltm?.preset, "coding");
      assert.equal(memCfg?.rehearsal, false, "reference host preserves explicit rehearsal: false override");
      assert.equal(inspect.slots.compaction, "@arnilo/prism-memory-system");
      assert.ok(inspect.tools.some((tool) => tool.name === "memory.insert"));
      assert.ok(inspect.tools.some((tool) => tool.name === "memory.recall"));
      assert.equal(
        inspect.packages.some((entry) => entry.name === "@arnilo/prism-knowledge/wiki"),
        false,
        "ontology stays off without explicit ontology: true",
      );
      const session = await coding.session({ id: "optin-coding", create: true });
      await session.run("Note our coding preset check.");
      await session.close();
      assert.equal(existsSync(join(optInRoot, "memory")), true, "explicit opt-in initializes the host LTM root");
    } finally {
      await coding.dispose();
    }
  } finally {
    rmSync(optInRoot, { recursive: true, force: true });
  }

  // 3. Project manifest supplying the `ltm` authority key is refused fail-closed (`config_scope_denied`) before setup.
  const projectRoot = mkdtempSync(join(tmpdir(), "pa-memory-project-denied-"));
  try {
    const projectMemoryDir = join(projectRoot, "memory");
    const projectInstance = bindManifestInstance(
      memorySystem().definition,
      { ltm: { preset: "coding", tools: { root: projectMemoryDir } } },
      { optional: false, source: { kind: "manifest", scope: "project", scopes: { ltm: "project" } } },
    );
    await assert.rejects(
      createAgent({ model: MODEL, packages: [projectInstance] }),
      (error: unknown) => error instanceof PackageLoadError && error.code === "config_scope_denied" && error.path === "/ltm",
    );
    assert.equal(existsSync(projectMemoryDir), false, "refused project override creates no LTM store");
  } finally {
    rmSync(projectRoot, { recursive: true, force: true });
  }

  // 4. LLM compaction opt-in (`compaction: "llm"`): without `memory`, no memory package loads; with `memory`, LTM loads
  // with `context.compaction: false` and `rehearsal: false` while LLM compaction owns the slot.
  const llmRoot = mkdtempSync(join(tmpdir(), "pa-memory-explicit-llm-"));
  mkdirSync(join(llmRoot, "workspace"));
  try {
    const llmOnly = await createCodingWorker({ ...config(llmRoot), compaction: "llm" }, { packages: [mockProvider([[providerDone()]])] });
    try {
      assert.equal(llmOnly.inspect().slots.compaction, "@arnilo/prism-extensions/compaction");
      assert.equal(
        llmOnly.inspect().packages.some((entry) => entry.name === "@arnilo/prism-memory-system"),
        false,
      );
      assert.equal(existsSync(join(llmRoot, "memory")), false);
    } finally {
      await llmOnly.dispose();
    }

    const llmWithLtm = await createCodingWorker(
      { ...config(llmRoot), compaction: "llm", memory: "coding" },
      { packages: [mockProvider([[providerDone()]])] },
    );
    try {
      assert.equal(llmWithLtm.inspect().slots.compaction, "@arnilo/prism-extensions/compaction");
      const memPkg = llmWithLtm.inspect().packages.find((entry) => entry.name === "@arnilo/prism-memory-system");
      const memCfg = memPkg?.config as { context?: { compaction?: boolean }; ltm?: { preset?: string }; rehearsal?: unknown } | undefined;
      assert.equal(memCfg?.context?.compaction, false);
      assert.equal(memCfg?.rehearsal, false);
      assert.equal(memCfg?.ltm?.preset, "coding");
      assert.equal(existsSync(join(llmRoot, "memory")), true);
    } finally {
      await llmWithLtm.dispose();
    }
  } finally {
    rmSync(llmRoot, { recursive: true, force: true });
  }
});
