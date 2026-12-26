/**
 * Plan 220 Task 3: skill graduation. A mature procedure is proposed as a skill: the draft parses as a SKILL.md, a person
 * confirms through host.ui, the host's accept service writes it, and the procedure is marked graduated and leaves cue
 * delivery. Anything short of a written skill records `proposed`; the package itself never writes a skill file.
 */
import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createAgent,
  createMemorySessionStore,
  definePackage,
  type HostUi,
  type HostUiRequest,
  type HostUiResponse,
  type JsonObject,
  parseSkillFile,
  type SessionContext,
} from "@arnilo/prism";
import { mockProvider } from "@arnilo/prism/testing";
import { createMemoryVectorStore, type Memory, type VectorStore } from "@arnilo/prism-memory-system/core";
import { createMarkdownMemoryStores } from "@arnilo/prism-memory-system/core/fabric";
import memorySystem, { createLongTermMemory, createMemory, MEMORY_SKILL_ACCEPT_SERVICE } from "../../index.js";
import { resolveMemoryFabricConfig } from "../config.js";
import { createFabricProcedures } from "../delivery/procedures.js";
import { createFabricLifecycle } from "../lifecycle/index.js";
import {
  createSkillGraduation,
  type MemorySkillAcceptHandler,
  type MemorySkillDraft,
  renderSkillDraft,
  resolveFabricSkillsOptions,
  sanitizeSkillName,
} from "../skills.js";
import { MEMORY_NOTE_METADATA_KEY, parseMemoryNoteMetadata } from "../types.js";

const TENANT = "prism";
const RESOURCE = "projects/demo--01234567";

/** Write a fact and a structured procedure citing it, then set the procedure's maturity directly. */
async function seed(
  memory: Memory,
  store: VectorStore,
  maturity: { status?: "verified" | "candidate"; successes: number; failures: number; sessions: number; flags?: string[] },
  content = "Running the memory suites",
): Promise<{ id: string; evidence: string }> {
  const fabric = createLongTermMemory({
    memory,
    scopes: [{ level: "project", memory }],
    consolidate: false,
    vectorStore: store,
    lifecycle: resolveMemoryFabricConfig({}).lifecycle,
  });
  const evidence = await fabric.remember({ kind: "fact", content: `the memory suites time out by default (${content})` });
  const note = await fabric.remember({
    kind: "procedure",
    content,
    when: { paths: ["packages/memory/**"], tool: "bash" },
    steps: ["Run suites with --timeout=0", "Read the first failure only"],
    preconditions: ["Bun 1.4.4 or later"],
    evidence: [evidence.id],
  });
  await memory.patchMetadata(note.id, (metadata) => {
    const fabricFields = metadata[MEMORY_NOTE_METADATA_KEY] as JsonObject;
    return {
      ...metadata,
      status: maturity.status ?? "verified",
      [MEMORY_NOTE_METADATA_KEY]: {
        ...fabricFields,
        useSessions: maturity.sessions,
        ...(maturity.flags === undefined ? {} : { flags: maturity.flags }),
        procedure: { ...(fabricFields.procedure as JsonObject), successes: maturity.successes, failures: maturity.failures },
      },
    };
  });
  return { id: note.id, evidence: evidence.id };
}

function harness() {
  const store = createMemoryVectorStore();
  const project = createMemory({ tenantId: TENANT, resourceId: RESOURCE, threadId: "default", vectorStore: store });
  const lifecycle = createFabricLifecycle(project);
  return { store, project, lifecycle };
}

function ui(answer: (request: HostUiRequest) => HostUiResponse | Promise<HostUiResponse>): HostUi & { requests: HostUiRequest[] } {
  const requests: HostUiRequest[] = [];
  return {
    requests,
    async request(request) {
      requests.push(request);
      return answer(request);
    },
  } as HostUi & { requests: HostUiRequest[] };
}

function graduation(
  h: ReturnType<typeof harness>,
  options: { host?: HostUi; handler?: MemorySkillAcceptHandler; taken?: readonly string[]; onGraduated?: (id: string) => void } = {},
) {
  return createSkillGraduation({
    scopes: [{ memory: h.project, lifecycle: h.lifecycle }],
    options: resolveFabricSkillsOptions(undefined),
    scanMetadata: h.store.scanMetadata!.bind(h.store),
    host: () => options.host,
    handler: () => options.handler,
    skill: (name) => (options.taken?.includes(name) ? { name, instructions: "x" } : undefined),
    ...(options.onGraduated === undefined ? {} : { onGraduated: options.onGraduated }),
  });
}

async function procedureOf(memory: Memory, id: string) {
  const row = await memory.getEntry(id);
  return { status: row?.metadata?.status, metadata: parseMemoryNoteMetadata(row?.metadata)! };
}

describe("skill graduation (plan 220 Task 3)", () => {
  it("eligible_procedure_proposed_with_valid_skill_frontmatter", async () => {
    const h = harness();
    const eligible = await seed(h.project, h.store, { successes: 5, failures: 1, sessions: 3 });
    // Each gate refuses on its own.
    await seed(h.project, h.store, { successes: 4, failures: 0, sessions: 3 }, "Too few successes");
    await seed(h.project, h.store, { successes: 5, failures: 0, sessions: 2 }, "Too few sessions");
    await seed(h.project, h.store, { successes: 5, failures: 2, sessions: 3 }, "Too many failures");
    await seed(h.project, h.store, { status: "candidate", successes: 9, failures: 0, sessions: 5 }, "Still a candidate");
    await seed(h.project, h.store, { successes: 9, failures: 0, sessions: 5, flags: ["policy-bypass"] }, "Flagged one");
    const drafts: MemorySkillDraft[] = [];
    const host = ui(() => ({ status: "answered", value: true }));
    const g = graduation(h, {
      host,
      handler: (draft) => {
        drafts.push(draft);
        return { written: true, path: `/skills/${draft.name}/SKILL.md` };
      },
    });
    assert.deepEqual(
      (await g.eligible()).map((item) => item.id),
      [eligible.id],
    );
    const proposals = await g.propose();
    assert.deepEqual(proposals, [
      { id: eligible.id, name: "running-the-memory-suites", outcome: "graduated", path: "/skills/running-the-memory-suites/SKILL.md" },
    ]);
    // One confirm, carrying the draft.
    assert.equal(host.requests.length, 1);
    assert.equal(host.requests[0]!.kind, "confirm");
    assert.match(host.requests[0]!.title, new RegExp(`\\[${eligible.id}\\] as skill "running-the-memory-suites"`));
    const draft = drafts[0]!;
    assert.ok((host.requests[0] as { detail?: string }).detail?.includes(draft.content));
    // The draft parses with the kernel's SKILL.md parser (plan 190).
    const skill = parseSkillFile(draft.content, `/skills/${draft.name}/SKILL.md`);
    assert.equal(skill.name, "running-the-memory-suites");
    assert.equal(skill.description, "Running the memory suites");
    assert.deepEqual(skill.metadata?.metadata, {
      "prism-source": "memory",
      "prism-procedure": eligible.id,
      "prism-evidence": eligible.evidence,
    });
    assert.match(skill.instructions ?? "", /## When to use\n\n- Files touched match: `packages\/memory\/\*\*`\n- The `bash` tool is used/);
    assert.match(skill.instructions ?? "", /## Before you start\n\n- Bun 1\.4\.4 or later/);
    assert.match(skill.instructions ?? "", /## Steps\n\n1\. Run suites with --timeout=0\n2\. Read the first failure only/);
    assert.match(
      skill.instructions ?? "",
      new RegExp(`5 passed and 1 failed outcome\\(s\\) across 3 session\\(s\\)\\.\nEvidence notes: ${eligible.evidence}\\.`),
    );

    // Names are sanitised; frontmatter values are quoted, so note text cannot open a key.
    assert.equal(sanitizeSkillName("Deploy: the API (v2)!", "0123456789ab"), "deploy-the-api-v2");
    assert.equal(sanitizeSkillName("¡¿?", "0123456789ab"), "procedure-0123456789ab");
    const hostile = renderSkillDraft({
      id: "0123456789ab",
      text: 'Ship it"\nname: evil\ndescription: x',
      procedure: { steps: ["one"] },
      evidence: [],
    });
    const parsed = parseSkillFile(hostile.content, "/s/ship-it/SKILL.md");
    assert.equal(parsed.name, "ship-it");
    assert.equal(parsed.description, 'Ship it"');
  });

  it("host_unavailable_or_deny_leaves_procedure_proposed", async () => {
    const h = harness();
    const { id } = await seed(h.project, h.store, { successes: 6, failures: 0, sessions: 4 });
    const before = await procedureOf(h.project, id);
    const written: MemorySkillDraft[] = [];
    const handler: MemorySkillAcceptHandler = (draft) => {
      written.push(draft);
      return { written: true };
    };
    const cases: { host?: HostUi; handler?: MemorySkillAcceptHandler; taken?: string[]; reason: string }[] = [
      { reason: "unavailable", handler },
      { host: ui(() => ({ status: "unavailable" })), handler, reason: "unavailable" },
      { host: ui(() => ({ status: "answered", value: false })), handler, reason: "denied" },
      { host: ui(() => ({ status: "dismissed" })), handler, reason: "dismissed" },
      {
        host: ui(() => {
          throw new Error("ui crashed");
        }),
        handler,
        reason: "unavailable",
      },
      { host: ui(() => ({ status: "answered", value: true })), reason: "no_handler" },
      {
        host: ui(() => ({ status: "answered", value: true })),
        handler: () => {
          throw new Error("disk full");
        },
        reason: "handler_failed",
      },
      {
        host: ui(() => ({ status: "answered", value: true })),
        handler: () => ({ written: false, reason: "skill_conflict" }),
        reason: "skill_conflict",
      },
      // A taken name is refused before anyone is asked.
      { host: ui(() => ({ status: "answered", value: true })), handler, taken: ["running-the-memory-suites"], reason: "skill_conflict" },
    ];
    for (const item of cases) {
      const proposals = await graduation(h, item).propose();
      assert.deepEqual(proposals, [{ id, name: "running-the-memory-suites", outcome: "proposed", reason: item.reason }], item.reason);
      const after = await procedureOf(h.project, id);
      assert.equal(after.status, "verified");
      assert.deepEqual(after.metadata.procedure?.skill?.state, "proposed");
      assert.equal(after.metadata.procedure?.skill?.reason, item.reason);
      // Counters and structure are untouched: the procedure is left as it was, and stays eligible.
      assert.equal(after.metadata.procedure?.successes, before.metadata.procedure?.successes);
      assert.deepEqual(after.metadata.procedure?.steps, before.metadata.procedure?.steps);
    }
    assert.equal(written.length, 0, "nothing reached a write");
    const taken = cases.at(-1)!.host as HostUi & { requests: HostUiRequest[] };
    assert.equal(taken.requests.length, 0, "a taken name never asks");
    assert.equal((await graduation(h).eligible()).length, 1, "a proposed procedure stays eligible");
  });

  it("accepted_skill_written_by_host_and_procedure_marked_graduated", async () => {
    const root = await mkdtemp(join(tmpdir(), "prism-skills-"));
    const skillsDir = join(root, "skills");
    await mkdir(skillsDir);
    const config = { tools: { root }, scopes: { user: false, agent: false, project: { root } }, delivery: { procedures: true } };
    const resolved = resolveMemoryFabricConfig(config);
    const resourceId = resolved.scopes.active[0]!.resourceId;
    let id: string;
    {
      const stores = await createMarkdownMemoryStores({ root: join(root, "notes") });
      try {
        const memory = createMemory({ tenantId: TENANT, resourceId, threadId: "default", vectorStore: stores.vectorStore });
        ({ id } = await seed(memory, stores.vectorStore, { successes: 5, failures: 0, sessions: 3 }));
      } finally {
        await stores.close();
      }
    }
    // The host's accept handler: a host package providing the service, writing into the host's skills directory.
    const hostSkills = definePackage({
      name: "@acme/host-skills",
      version: "1.0.0",
      requires: { api: 3 },
      setup(prism) {
        const accept: MemorySkillAcceptHandler = async (draft) => {
          await mkdir(join(skillsDir, draft.name));
          const path = join(skillsDir, draft.name, "SKILL.md");
          await writeFile(path, draft.content, { flag: "wx" });
          return { written: true, path };
        };
        prism.services.provide(MEMORY_SKILL_ACCEPT_SERVICE, accept);
      },
    })();
    const host = ui(() => ({ status: "answered", value: true }));
    const agent = await createAgent({
      model: { provider: "mock", model: "main" },
      host: { ui: host },
      skills: { dirs: [skillsDir] },
      packages: [mockProvider([]), memorySystem({ ltm: config }), hostSkills],
      slots: { store: createMemorySessionStore() },
    });
    try {
      const listed = (await agent.commands.run("memory:skills:propose", { list: true })) as JsonObject;
      assert.deepEqual(listed.eligible, [id]);
      const result = (await agent.commands.run("memory:skills:propose", {})) as JsonObject;
      const path = join(skillsDir, "running-the-memory-suites", "SKILL.md");
      assert.deepEqual(result.proposals, [{ id, name: "running-the-memory-suites", outcome: "graduated", path }]);
      assert.equal(parseSkillFile(readFileSync(path, "utf8"), path).name, "running-the-memory-suites");
      // A second pass finds nothing: a graduated procedure is not proposed again.
      assert.deepEqual(((await agent.commands.run("memory:skills:propose", {})) as JsonObject).proposals, []);
      // After a reload, the skill is in the catalog.
      await agent.reload();
      assert.ok(agent.skills.some((skill) => skill.name === "running-the-memory-suites"));
    } finally {
      await agent.dispose();
    }
    const stores = await createMarkdownMemoryStores({ root: join(root, "notes") });
    try {
      const memory = createMemory({ tenantId: TENANT, resourceId, threadId: "default", vectorStore: stores.vectorStore });
      const { metadata } = await procedureOf(memory, id);
      assert.equal(metadata.procedure?.skill?.state, "graduated");
      assert.equal(metadata.procedure?.skill?.name, "running-the-memory-suites");
      assert.equal(
        metadata.links?.some((link) => link.relation === "evidence"),
        true,
        "its evidence stays",
      );
      // No longer cue-delivered: the skill replaces it.
      const procedures = createFabricProcedures({
        scopes: [{ level: "project", memory }],
        options: { maxPerTurn: 1, budgetTokens: 300 },
        scanMetadata: stores.vectorStore.scanMetadata!.bind(stores.vectorStore),
        state: { get: () => undefined, set: async () => {} },
      });
      const block = await procedures.render({ id: "s" } as unknown as SessionContext, {
        turnKey: "u1",
        paths: ["packages/memory/src/a.ts"],
        tools: ["bash"],
      });
      assert.equal(block, undefined, "a graduated procedure is never delivered");
    } finally {
      await stores.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("package_never_writes_skill_files", async () => {
    // The code contract: the graduation module has no file-writing import; the host's handler is the only writer.
    const source = readFileSync(new URL("../skills.ts", import.meta.url), "utf8");
    assert.doesNotMatch(source, /from "node:fs|from "fs|Bun\.write|writeFile/);
    // And in a running agent: accepted with no handler bound, nothing is written anywhere under the root.
    const root = await mkdtemp(join(tmpdir(), "prism-skills-none-"));
    const config = { tools: { root }, scopes: { user: false, agent: false, project: { root } } };
    const resourceId = resolveMemoryFabricConfig(config).scopes.active[0]!.resourceId;
    {
      const stores = await createMarkdownMemoryStores({ root: join(root, "notes") });
      try {
        const memory = createMemory({ tenantId: TENANT, resourceId, threadId: "default", vectorStore: stores.vectorStore });
        await seed(memory, stores.vectorStore, { successes: 5, failures: 0, sessions: 3 });
      } finally {
        await stores.close();
      }
    }
    const agent = await createAgent({
      model: { provider: "mock", model: "main" },
      host: { ui: ui(() => ({ status: "answered", value: true })) },
      packages: [mockProvider([]), memorySystem({ ltm: config })],
      slots: { store: createMemorySessionStore() },
    });
    try {
      const result = (await agent.commands.run("memory:skills:propose", {})) as JsonObject;
      assert.equal((result.proposals as JsonObject[])[0]?.reason, "no_handler");
    } finally {
      await agent.dispose();
    }
    const walk = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
        entry.isDirectory() ? walk(join(dir, entry.name)) : [join(dir, entry.name)],
      );
    assert.deepEqual(
      walk(root).filter((file) => file.endsWith("SKILL.md")),
      [],
      "no SKILL.md anywhere",
    );
    assert.equal(existsSync(join(root, "skills")), false);
    await rm(root, { recursive: true, force: true });
  });
});

describe("Sleep skills job (plan 221 Task 5)", () => {
  async function seeded(prefix: string) {
    const root = await mkdtemp(join(tmpdir(), prefix));
    const config = { tools: { root }, scopes: { user: false, agent: false, project: { root } } };
    const resourceId = resolveMemoryFabricConfig(config).scopes.active[0]!.resourceId;
    const stores = await createMarkdownMemoryStores({ root: join(root, "notes") });
    let id: string;
    try {
      const memory = createMemory({ tenantId: TENANT, resourceId, threadId: "default", vectorStore: stores.vectorStore });
      ({ id } = await seed(memory, stores.vectorStore, { successes: 5, failures: 0, sessions: 3 }));
    } finally {
      await stores.close();
    }
    return { root, config, resourceId, id };
  }

  it("sleep_lists_skill_proposals_without_session", async () => {
    const { root, config, resourceId, id } = await seeded("prism-sleep-skills-list-");
    // An unattended agent: no host UI, so nobody can be asked.
    const agent = await createAgent({
      model: { provider: "mock", model: "main" },
      packages: [mockProvider([]), memorySystem({ ltm: config, sleep: {} })],
      slots: { store: createMemorySessionStore() },
    });
    try {
      const report = (await agent.commands.run("memory:sleep", { jobs: ["skills"] })) as JsonObject;
      assert.equal(report.ok, true);
      assert.equal(report.calls, 0);
      const skills = (report.jobs as JsonObject).skills as JsonObject;
      assert.deepEqual(skills.detail, { eligible: 1, graduated: 0, proposed: 0, listed: [id] });
      const status = (await agent.commands.run("memory:status", {})) as JsonObject;
      assert.deepEqual(status.skillsEligible, [id]);
      assert.match(String(status.text), new RegExp(`Ready to propose as skills \\(memory:skills:propose\\): ${id}`));
    } finally {
      await agent.dispose();
    }
    // Listing records nothing: the next interactive run can still ask.
    const stores = await createMarkdownMemoryStores({ root: join(root, "notes") });
    try {
      const memory = createMemory({ tenantId: TENANT, resourceId, threadId: "default", vectorStore: stores.vectorStore });
      assert.equal((await procedureOf(memory, id)).metadata.procedure?.skill, undefined);
    } finally {
      await stores.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("sleep_asks_a_person_once_and_not_again_after_no", async () => {
    const { root, config } = await seeded("prism-sleep-skills-ask-");
    const host = ui(() => ({ status: "answered", value: false }));
    const agent = await createAgent({
      model: { provider: "mock", model: "main" },
      host: { ui: host },
      packages: [mockProvider([]), memorySystem({ ltm: config, sleep: {} })],
      slots: { store: createMemorySessionStore() },
    });
    try {
      // Run from a session, so the person there is asked.
      const session = await agent.session({ id: "s", create: true });
      const first = (await agent.commands.run("memory:sleep", { jobs: ["skills"] }, { session })) as JsonObject;
      assert.deepEqual(((first.jobs as JsonObject).skills as JsonObject).detail, { eligible: 1, graduated: 0, proposed: 1, listed: [] });
      assert.equal(host.requests.length, 1);
      assert.match(String((host.requests[0] as { title?: string } | undefined)?.title), /as skill "running-the-memory-suites"/);
      // Turned down: Sleep does not ask again (memory:skills:propose still can).
      await agent.commands.run("memory:sleep", { jobs: ["skills"] }, { session });
      assert.equal(host.requests.length, 1);
      // Without a session the run asks nobody, though the host has a UI.
      await agent.commands.run("memory:sleep", { jobs: ["skills"] });
      assert.equal(host.requests.length, 1);
    } finally {
      await agent.dispose();
      await rm(root, { recursive: true, force: true });
    }
  });
});
