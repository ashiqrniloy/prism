/**
 * Plan 220 Task 3: the reference host's half of skill graduation. With long-term memory on, the coding worker lists
 * `<workspace>/.prism/skills`, provides the memory system's accept handler, refuses a taken name before writing, and
 * reloads at the next idle point so an accepted skill joins the catalog after the run, never mid-run.
 */
import { test } from "bun:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Agent, definePackage, type JsonObject } from "@arnilo/prism";
import { mockProvider, providerDone, providerTextDelta, providerToolCall, toolCallContent } from "@arnilo/prism/testing";
import { MEMORY_SKILL_ACCEPT_SERVICE, type MemorySkillAcceptHandler, type MemorySkillAcceptResult } from "@arnilo/prism-memory-system";
import { createCodingWorker } from "../host/coding.js";
import type { HostConfig } from "../host/config.js";
import { hostSkillsDir } from "../host/skills.js";

const MODEL = { provider: "mock", model: "m", limits: { contextWindow: 64_000, maxOutputTokens: 0 } };

function config(root: string): HostConfig {
  return {
    models: { orchestrator: MODEL, coding: MODEL, research: MODEL },
    storePath: join(root, "sessions.db"),
    workspace: join(root, "workspace"),
    approval: "auto",
    allowUnsandboxedAuto: true,
    web: { backend: "obscura" },
    memory: "coding",
  };
}

const draft = (name: string) => ({
  name,
  description: "Running the memory suites",
  content: `---\nname: "${name}"\ndescription: "Running the memory suites"\nmetadata:\n  prism-source: "memory"\n---\n# Running the memory suites\n\n1. Run suites with --timeout=0\n`,
  procedureId: "0123456789ab",
  evidence: [],
});

/** Stands in for the memory system's propose step: calls the host's accept handler, as a tool and as a command. */
function probe(seen: { midRun?: boolean; result?: MemorySkillAcceptResult }, agentRef: () => Agent | undefined) {
  return definePackage({
    name: "@acme/accept-probe",
    version: "1.0.0",
    requires: { api: 2 },
    setup(prism) {
      const accept = (name: string) => prism.services.require<MemorySkillAcceptHandler>(MEMORY_SKILL_ACCEPT_SERVICE)(draft(name));
      prism.tools.register({
        name: "probe_accept",
        description: "Accepts a skill draft.",
        effects: [],
        parameters: { type: "object", properties: { name: { type: "string" } }, required: ["name"], additionalProperties: false },
        async execute(args, context) {
          const name = String(args.name);
          seen.result = await accept(name);
          seen.midRun = agentRef()?.skills.some((skill) => skill.name === name) ?? false;
          return { toolCallId: context.toolCallId, name: "probe_accept", value: seen.result as unknown as JsonObject };
        },
      });
      prism.commands.register({
        name: "probe:accept",
        description: "Accepts a skill draft.",
        args: { type: "object", properties: { name: { type: "string" } }, additionalProperties: false },
        run: async (args) => (await accept(String(args.name))) as unknown as JsonObject,
      });
    },
  })();
}

test("accept_handler_refuses_a_taken_skill_name", async () => {
  const root = mkdtempSync(join(tmpdir(), "pa-skills-taken-"));
  const cfg = config(root);
  // A skill the host already lists under the same name.
  mkdirSync(join(hostSkillsDir(cfg.workspace), "existing"), { recursive: true });
  writeFileSync(join(hostSkillsDir(cfg.workspace), "existing", "SKILL.md"), "---\nname: existing\ndescription: d\n---\nbody\n");
  let agent: Agent | undefined;
  const seen = {};
  try {
    agent = await createCodingWorker(cfg, { packages: [mockProvider([]), probe(seen, () => agent)] });
    assert.ok(
      agent.skills.some((skill) => skill.name === "existing"),
      "the host lists .prism/skills",
    );
    assert.deepEqual(await agent.commands.run("probe:accept", { name: "existing" }), { written: false, reason: "skill_conflict" });
    assert.deepEqual(await agent.commands.run("probe:accept", { name: "../escape" }), { written: false, reason: "invalid_name" });
    assert.equal(existsSync(join(cfg.workspace, ".prism", "escape")), false);
    // A free name is written once; a second write of the same name is refused, not overwritten.
    const path = join(hostSkillsDir(cfg.workspace), "fresh", "SKILL.md");
    assert.deepEqual(await agent.commands.run("probe:accept", { name: "fresh" }), { written: true, path });
    assert.deepEqual(await agent.commands.run("probe:accept", { name: "fresh" }), { written: false, reason: "skill_conflict" });
  } finally {
    await agent?.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

test("accepted_skill_appears_after_reload_not_mid_run", async () => {
  const root = mkdtempSync(join(tmpdir(), "pa-skills-reload-"));
  const cfg = config(root);
  mkdirSync(cfg.workspace, { recursive: true });
  let agent: Agent | undefined;
  const seen: { midRun?: boolean; result?: MemorySkillAcceptResult } = {};
  try {
    const provider = mockProvider([
      [providerToolCall(toolCallContent("p1", "probe_accept", { name: "memory-suites" })), providerDone()],
      [providerTextDelta("done"), providerDone()],
    ]);
    agent = await createCodingWorker(cfg, { packages: [provider, probe(seen, () => agent)] });
    const session = await agent.session({ id: "graduate", create: true });
    await session.run("graduate it");
    assert.equal(seen.result?.written, true);
    assert.equal(seen.midRun, false, "never in the catalog mid-run");
    // The host reloads at the next idle point, after the run settled.
    const deadline = Date.now() + 5_000;
    while (!agent.skills.some((skill) => skill.name === "memory-suites") && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.ok(
      agent.skills.some((skill) => skill.name === "memory-suites"),
      "the accepted skill is listed after the reload",
    );
    await session.close();
  } finally {
    await agent?.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});
