import { test } from "bun:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mockProvider, providerDone } from "@arnilo/prism/testing";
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
