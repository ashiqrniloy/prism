import { afterEach, describe, it } from "bun:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createAgent, definePackage, type JsonObject, type ToolDefinition } from "@arnilo/prism";
import {
  mockProvider,
  packageConformance,
  providerDone,
  providerTextDelta,
  providerToolCall,
  toolCallContent,
} from "@arnilo/prism/testing";
import { createMemoryWorkDraftStore } from "../connectors/drafts.js";
import { createMemoryIdempotencyStore } from "../connectors/idempotency.js";
import type { AgentIdentity } from "../connectors/identity.js";
import { WORK_MUTATING_TOOL_NAMES, writeToolRequirements } from "../connectors/tools.js";
import type { ExternalRecipientPolicy, WorkApprovalGate, WorkDraftStore } from "../connectors/types.js";
import type { DocumentReader } from "../document-reader/index.js";
import toolsWork, { createOfficeTools } from "../index.js";
import { closeWorkerPool, runInPool, workerPoolStats } from "../runtime/worker-pool.js";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "../../../../..");
const ROOT = tmpdir();
const M365_ENV = "PRISM_TEST_WORK_M365_TOKEN";
const MISTRAL_ENV = "PRISM_TEST_WORK_MISTRAL_KEY";

const tempDirs: string[] = [];
const THOUSAND_PAGE_PDF = join(dirname(fileURLToPath(import.meta.url)), "../document-reader/__tests__/fixtures/thousand-page.pdf");

/** A package that hands the `work.reader` service out to the test. */
function readerTap(onReader: (reader: DocumentReader | undefined) => void) {
  return definePackage<Record<string, never>>({
    name: "test-work-reader-tap",
    version: "0.0.0",
    requires: { api: 2 },
    setup: (prism) => onReader(prism.services.consume<DocumentReader>("work.reader")),
  })();
}

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop() as string, { recursive: true, force: true });
  delete process.env[M365_ENV];
  delete process.env[MISTRAL_ENV];
});

function identityFromJson(): AgentIdentity {
  return { ...identityJson(), verified: true } as unknown as AgentIdentity;
}

/** An `AgentIdentity` as JSON, for a connector config. */
function identityJson(): JsonObject {
  return {
    tenantId: "tenant-test",
    principal: { kind: "service", id: "svc-test" },
    scopes: ["work.read"],
    issuedAt: new Date(Date.now() - 1000).toISOString(),
  };
}

/** A fake `m365` binary: logs each argv line and answers `version` and every op with JSON. */
function fakeM365(): { binary: string; calls: () => string[] } {
  const dir = mkdtempSync(join(tmpdir(), "prism-work-m365-"));
  tempDirs.push(dir);
  const log = join(dir, "calls.log");
  const binary = join(dir, "m365");
  writeFileSync(
    binary,
    [
      "#!/bin/sh",
      `echo "$*" >> '${log}'`,
      'case "$1" in',
      '  version) echo \'{"version":"10.0.0"}\' ;;',
      '  *) echo \'{"id":"sent-1"}\' ;;',
      "esac",
      "",
    ].join("\n"),
  );
  chmodSync(binary, 0o755);
  writeFileSync(log, "");
  return {
    binary,
    calls: () =>
      readFileSync(log, "utf8")
        .split("\n")
        .filter((line) => line.length > 0 && !line.startsWith("version")),
  };
}

/** Executable tool definitions, read through the host package's `tools.list()` once the agent is built. */
let listTools: () => readonly ToolDefinition[] = () => [];

/** A host package that provides the given connector services, listed before toolsWork. */
function hostServices(services: Record<string, unknown>) {
  return definePackage({
    name: "test-work-host-services",
    version: "0.0.0",
    requires: { api: 2 },
    setup: (prism) => {
      for (const [name, service] of Object.entries(services)) prism.services.provide(name, service);
      listTools = () => prism.tools.list();
    },
  })();
}

function m365Package(binary: string, allowedOps?: readonly string[]) {
  process.env[M365_ENV] = "prism-work-m365-token";
  return toolsWork({
    root: ROOT,
    connectors: {
      microsoft365: {
        credential: `env:${M365_ENV}`,
        binary,
        configDir: ROOT,
        identity: identityJson(),
        ...(allowedOps ? { allowedOps: [...allowedOps] } : {}),
      },
    },
  });
}

function tool(name: string): ToolDefinition {
  const found = listTools().find((candidate) => candidate.name === name);
  assert.ok(found, `${name} is registered`);
  return found;
}

const MAIL_ARGS = { to: "alice@corp.example", subject: "Q4", bodyContents: "numbers attached" };

function callContext(id: string) {
  return { toolCallId: id, sessionId: "s", runId: "r", idempotencyKey: `key-${id}`, signal: new AbortController().signal };
}

describe("@arnilo/prism-tools/work connector write services", () => {
  it("no_services_registers_read_tools_only", async () => {
    const fake = fakeM365();
    const agent = await createAgent({ model: { provider: "mock", model: "m" }, packages: [m365Package(fake.binary)] });
    try {
      const names = agent.tools.map((candidate) => candidate.name);
      assert.ok(names.includes("m365_mail_list"));
      assert.ok(names.includes("m365_mail_get"));
      assert.equal(
        names.some((name) => name.includes("_draft_")),
        false,
        "no connector write tool registers without the host services",
      );
      const note = agent.inspect().statusNotes.find((entry) => entry.message.includes("connector write tools need"));
      assert.ok(note, "the dropped write tools are noted");
      assert.equal(note.level, "info");
      assert.match(note.message, /work\.idempotency/);
      assert.match(note.message, /work\.approval or work\.drafts/);
      assert.match(note.message, /work\.recipients/);
      assert.match(note.message, /registering read tools only/);
    } finally {
      await agent.dispose();
    }
  });

  it("recipient_tools_need_the_recipient_policy", async () => {
    const fake = fakeM365();
    const agent = await createAgent({
      model: { provider: "mock", model: "m" },
      packages: [
        hostServices({ "work.idempotency": createMemoryIdempotencyStore(), "work.approval": { isApproved: () => false } }),
        m365Package(fake.binary, ["version", "mail.list", "mail.get", "mail.send", "calendar.add", "file.share", "todo.add"]),
      ],
    });
    try {
      const names = agent.tools.map((candidate) => candidate.name);
      assert.ok(names.includes("m365_calendar_draft_add"));
      assert.ok(names.includes("m365_todo_draft_add"));
      assert.equal(names.includes("m365_mail_draft_send"), false);
      assert.equal(names.includes("m365_file_draft_share"), false);
      const note = agent.inspect().statusNotes.find((entry) => entry.message.includes("connector write tools need"));
      assert.ok(note);
      assert.match(note.message, /need the host services work\.recipients;/);
    } finally {
      await agent.dispose();
    }
  });

  it("approved_mail_send_runs_once_with_services", async () => {
    const fake = fakeM365();
    const approvedDigests = new Set<string>();
    const approval: WorkApprovalGate = {
      isApproved: (input) => "payloadDigest" in input && approvedDigests.has(input.payloadDigest ?? ""),
    };
    const recipients: ExternalRecipientPolicy = { allow: (address) => address.endsWith("@corp.example") };
    const provider = mockProvider(
      [
        [providerToolCall(toolCallContent("c1", "m365_mail_draft_send", MAIL_ARGS)), providerDone()],
        [providerTextDelta("sent"), providerDone()],
      ],
      { id: "mock" },
    );
    const agent = await createAgent({
      model: { provider: "mock", model: "m" },
      ownership: { tenantId: "local" },
      packages: [
        provider,
        hostServices({
          "work.idempotency": createMemoryIdempotencyStore(),
          "work.approval": approval,
          "work.recipients": recipients,
          "work.drafts": createMemoryWorkDraftStore({ ephemeral: true }),
        }),
        m365Package(fake.binary),
      ],
      hooks: (hooks) => hooks.on("tool.call", () => "allow"),
    });
    try {
      const send = tool("m365_mail_draft_send");
      const pending = (await send.execute(MAIL_ARGS, callContext("c0"))).value as {
        status: string;
        draftId: string;
        payloadDigest: string;
      };
      assert.equal(pending.status, "pending_approval");
      assert.ok(pending.draftId);
      assert.deepEqual(fake.calls(), [], "nothing is sent before approval");

      // The host approves the payload; the next call, through the kernel with agent ownership, sends once.
      approvedDigests.add(pending.payloadDigest);
      const session = await agent.session({ id: "work-send", create: true });
      await session.run("send it");
      await session.close();
      assert.equal(fake.calls().filter((line) => line.startsWith("outlook mail send")).length, 1, "one send through the kernel");

      // A repeat of the same call (same idempotency key) replays the stored result.
      const first = await send.execute(MAIL_ARGS, callContext("c2"));
      const repeat = await send.execute(MAIL_ARGS, callContext("c2"));
      assert.equal(fake.calls().filter((line) => line.startsWith("outlook mail send")).length, 2, "the repeat did not send again");
      assert.equal((first.value as { resourceId?: string }).resourceId, "sent-1");
      assert.deepEqual(
        (repeat.value as { resourceId?: string }).resourceId,
        (first.value as { resourceId?: string }).resourceId,
        "the repeat returns the stored result",
      );
    } finally {
      await agent.dispose();
    }
  });

  it("drafts_service_reaches_the_cli_adapter", async () => {
    const fake = fakeM365();
    const drafts: WorkDraftStore = createMemoryWorkDraftStore({ ephemeral: true });
    const agent = await createAgent({
      model: { provider: "mock", model: "m" },
      packages: [
        hostServices({ "work.idempotency": createMemoryIdempotencyStore(), "work.drafts": drafts }),
        m365Package(fake.binary, ["version", "mail.list", "mail.get", "todo.list", "todo.add"]),
      ],
    });
    try {
      const add = tool("m365_todo_draft_add");
      const args = { title: "file the report", listName: "Tasks" };
      const pending = (await add.execute(args, callContext("t0"))).value as { status: string; draftId: string };
      assert.equal(pending.status, "pending_approval");
      // The host approves the draft out of band in its own store.
      const stored = await drafts.getDraft({ draftId: pending.draftId, identity: identityFromJson(), provider: "microsoft365" });
      assert.ok(stored, "the draft lives in the host store");
      await drafts.markDraft({ draftId: pending.draftId, identity: identityFromJson(), status: "approved" });
      const done = (await add.execute({ draftId: pending.draftId }, callContext("t1"))).value as { status?: string; draftId: string };
      assert.notEqual(done.status, "pending_approval");
      assert.equal(fake.calls().filter((line) => line.startsWith("todo task add")).length, 1);
    } finally {
      await agent.dispose();
    }
  });

  it("every_mutating_tool_has_a_requirement_row", () => {
    for (const name of WORK_MUTATING_TOOL_NAMES) {
      const needs = writeToolRequirements(name);
      assert.ok(needs?.includes("work.idempotency") && needs.includes("work.approval_or_drafts"), name);
    }
    for (const name of [
      "m365_mail_draft_send",
      "m365_mail_draft_reply",
      "gws_mail_draft_send",
      "gws_mail_draft_reply",
      "m365_file_draft_share",
      "gws_file_draft_share",
    ]) {
      assert.ok(writeToolRequirements(name)?.includes("work.recipients"), name);
    }
    assert.equal(writeToolRequirements("m365_mail_get"), undefined);
  });
});

describe("@arnilo/prism-tools/work package", () => {
  it("tools_work_package_conformance", async () => {
    const result = await packageConformance(toolsWork({ root: ROOT }));
    assert.deepEqual(
      result.checks.filter((check) => !check.ok),
      [],
    );
    assert.equal(result.ok, true);
  });

  it("tools_work_groups_by_config", async () => {
    const withOffice = await createAgent({
      model: { provider: "mock", model: "m" },
      packages: [toolsWork({ root: ROOT })],
    });
    try {
      assert.ok(
        withOffice.tools.some((tool) => tool.name === "office_parse"),
        "the office group registers by default",
      );
    } finally {
      await withOffice.dispose();
    }

    const withoutOffice = await createAgent({
      model: { provider: "mock", model: "m" },
      packages: [toolsWork({ root: ROOT, office: { enabled: false } })],
    });
    try {
      assert.equal(
        withoutOffice.tools.some((tool) => tool.name.startsWith("office_") || tool.name === "sheet_read"),
        false,
        "office: { enabled: false } registers no office tool",
      );
    } finally {
      await withoutOffice.dispose();
    }

    // The 0.12 factory still builds the group for hosts that assemble their own list.
    assert.deepEqual(
      createOfficeTools({ filesystem: { root: ROOT, readFile: async () => new Uint8Array(), writeFile: async () => {} } }).map(
        (tool) => tool.name,
      ),
      ["office_parse", "office_import", "office_generate", "office_patch", "office_diff", "office_preview", "sheet_read"],
    );
  });

  it("http_transport_registers_file_get_with_the_inbound_scan", async () => {
    process.env[M365_ENV] = "prism-work-http-token";
    const httpAgent = (services: Record<string, unknown>) =>
      createAgent({
        model: { provider: "mock", model: "m" },
        packages: [
          hostServices(services),
          toolsWork({
            root: ROOT,
            connectors: {
              // No binary, no configDir: the HTTP transport needs only the credential and identity.
              microsoft365: { credential: `env:${M365_ENV}`, transport: "http", identity: identityJson() },
              google: { credential: `env:${M365_ENV}`, transport: "http", identity: identityJson() },
            },
          }),
        ],
      });
    const unscanned = await httpAgent({});
    try {
      const names = unscanned.tools.map((tool) => tool.name);
      assert.ok(names.includes("m365_mail_list"));
      assert.equal(
        names.some((name) => name.endsWith("_file_get") || name.endsWith("_attachment_get")),
        false,
      );
      const note = unscanned.inspect().statusNotes.find((entry) => entry.message.includes("work.scanInbound"));
      assert.equal(note?.level, "info");
      assert.match(note?.message ?? "", /m365_mail_attachment_get, m365_file_get, gws_mail_attachment_get, gws_file_get need/);
    } finally {
      await unscanned.dispose();
    }

    const http = await httpAgent({ "work.scanInbound": () => undefined });
    try {
      const names = http.tools.map((tool) => tool.name);
      for (const name of ["m365_file_get", "gws_file_get", "m365_mail_attachment_get", "gws_mail_attachment_get", "m365_mail_list"]) {
        assert.ok(names.includes(name), `${name} is registered with transport: "http"`);
      }
    } finally {
      await http.dispose();
    }

    // The CLI transport (the default) has no file_get and still needs configDir.
    const fake = fakeM365();
    const cli = await createAgent({ model: { provider: "mock", model: "m" }, packages: [m365Package(fake.binary)] });
    try {
      assert.equal(
        cli.tools.some((tool) => tool.name === "m365_file_get"),
        false,
      );
    } finally {
      await cli.dispose();
    }
  });

  it("tools_work_missing_parser_drops_formats_with_note", () => {
    // `mock.module` leaks to every later file in the same Bun process, so the mocked-`pdf-parse`
    // leg runs in a subprocess through the `.fixture.ts` probe instead.
    const fixture = join(REPO_ROOT, "packages/tools/work/src/__tests__/missing-parser.fixture.ts");
    const result = spawnSync("bun", ["test", fixture], { cwd: join(REPO_ROOT, "packages/tools/work"), encoding: "utf8" });
    assert.equal(result.status, 0, result.stdout + result.stderr);
  });

  it("tools_work_connector_without_credential_notes", async () => {
    delete process.env[M365_ENV];
    const agent = await createAgent({
      model: { provider: "mock", model: "m" },
      packages: [
        toolsWork({
          root: ROOT,
          connectors: {
            microsoft365: { credential: `env:${M365_ENV}`, binary: process.execPath, configDir: ROOT, identity: identityJson() },
          },
        }),
      ],
    });
    try {
      assert.equal(
        agent.tools.some((tool) => tool.name.startsWith("m365_")),
        false,
        "an unresolved credential registers no connector tool",
      );
      assert.ok(
        agent.inspect().statusNotes.some((note) => note.level === "warn" && note.message.includes("microsoft365")),
        "the unresolved credential is noted",
      );
    } finally {
      await agent.dispose();
    }
  });

  it("tools_work_secrets_never_echoed", async () => {
    const m365Sentinel = "prism-work-m365-canary-7a31";
    const ocrSentinel = "prism-work-ocr-canary-9c02";
    process.env[M365_ENV] = m365Sentinel;
    process.env[MISTRAL_ENV] = ocrSentinel;

    const agent = await createAgent({
      model: { provider: "mock", model: "m" },
      packages: [
        toolsWork({
          root: ROOT,
          connectors: {
            microsoft365: { credential: `env:${M365_ENV}`, binary: process.execPath, configDir: ROOT, identity: identityJson() },
          },
          reader: { ocr: { provider: "mistral", apiKey: `env:${MISTRAL_ENV}` } },
        }),
      ],
    });
    try {
      const dump = JSON.stringify(agent.inspect());
      assert.equal(dump.includes(m365Sentinel), false, "the connector token never surfaces in inspect()");
      assert.equal(dump.includes(ocrSentinel), false, "the OCR key never surfaces in inspect()");
      // The connector registered (the credential resolved), so the test is not vacuous.
      assert.ok(agent.tools.some((tool) => tool.name.startsWith("m365_")));
    } finally {
      await agent.dispose();
    }
  });

  it("office_parsers_not_loaded_unless_tools_work_listed", async () => {
    const script = [
      'const coding = await import("@arnilo/prism-tools/coding");',
      'const web = await import("@arnilo/prism-tools/web");',
      'const approval = await import("@arnilo/prism-extensions/approval");',
      'const { createAgent } = await import("@arnilo/prism");',
      "const seen = (needle) => Object.keys(require.cache ?? {}).some((key) => key.includes(needle));",
      'const heavy = () => ({ office: seen("@office-open"), mammoth: seen("mammoth"), pdf: seen("pdf-parse"), anydoc: seen("@firecrawl/anydoc") });',
      'const agent = await createAgent({ model: { provider: "mock", model: "m" }, packages: [',
      "  coding.default({ root: process.cwd() }),",
      '  web.default({ backend: "brave", apiKey: "env:PRISM_TEST_WEB_KEY" }),',
      '  approval.approvalPackage({ mode: "auto" }),',
      "]});",
      "await agent.dispose();",
      "const before = heavy();",
      'const work = await import("@arnilo/prism-tools/work");',
      'const withWork = await createAgent({ model: { provider: "mock", model: "m" }, packages: [work.default({ root: process.cwd() })] });',
      'const office = work.createOfficeTools().find((tool) => tool.name === "office_preview");',
      'await office.execute({ model: { kind: "doc", modelVersion: 1, blocks: [] } }, { toolCallId: "probe", signal: new AbortController().signal });',
      "await withWork.dispose();",
      "console.log(JSON.stringify({ before, after: heavy() }));",
    ].join("\n");
    const result = spawnSync("bun", ["-e", script], { cwd: REPO_ROOT, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    const probe = JSON.parse(result.stdout.trim()) as {
      before: Record<string, boolean>;
      after: Record<string, boolean>;
    };
    assert.deepEqual(
      probe.before,
      { office: false, mammoth: false, pdf: false, anydoc: false },
      "an agent without tools-work loads no office parser",
    );
    assert.equal(probe.after.office, true, "the probe is meaningful: executing an Office tool loads @office-open");
  });

  it("tools_work_disposes_worker_pool", async () => {
    const agent = await createAgent({
      model: { provider: "mock", model: "m" },
      packages: [toolsWork({ root: ROOT })],
    });
    try {
      await runInPool({ kind: "probe.echo", payload: "spawn" });
      assert.ok(workerPoolStats().workers > 0, "a worker is alive before dispose");
    } finally {
      await agent.dispose();
    }
    assert.equal(workerPoolStats().workers, 0, "onDispose closes the worker pool");
    await closeWorkerPool();
  });

  // Plan 265 Task 10: the package passes built-in parsers, which carry the pool mark, so its PDF
  // extraction runs on the pool (before, only a reader with no `parsers` option offloaded).
  it("package_reader_offloads_pdf", async () => {
    let reader: DocumentReader | undefined;
    const agent = await createAgent({
      model: { provider: "mock", model: "m" },
      packages: [toolsWork({ root: ROOT, reader: { formats: ["pdf"], maxPages: 1000 } }), readerTap((r) => (reader = r))],
    });
    try {
      assert.ok(reader, "the package provides work.reader");
      const before = workerPoolStats().completed;
      const result = await reader.extract({ buffer: readFileSync(THOUSAND_PAGE_PDF), path: "t.pdf" });
      assert.equal(result?.format, "pdf");
      assert.equal(result?.pages, 1000);
      assert.equal(workerPoolStats().completed, before + 1, "the extraction ran on the worker pool");
    } finally {
      await agent.dispose();
    }
  }, 30_000);

  it("disposing_one_agent_keeps_pool_for_another", async () => {
    let readerB: DocumentReader | undefined;
    const agentA = await createAgent({ model: { provider: "mock", model: "m" }, packages: [toolsWork({ root: ROOT, reader: {} })] });
    const agentB = await createAgent({
      model: { provider: "mock", model: "m" },
      packages: [toolsWork({ root: ROOT, reader: { maxPages: 1000 } }), readerTap((r) => (readerB = r))],
    });
    try {
      assert.ok(readerB);
      // B's extraction is in flight on the pool when A is disposed.
      const extraction = readerB.extract({ buffer: readFileSync(THOUSAND_PAGE_PDF), path: "t.pdf" });
      assert.equal(workerPoolStats().busy, 1);
      await agentA.dispose();
      const result = await extraction;
      assert.equal(result?.pages, 1000, "B's extraction completed after A was disposed");
    } finally {
      await agentB.dispose();
    }
    assert.equal(workerPoolStats().workers, 0, "the last agent's dispose closes the pool");
  }, 30_000);
});

describe("@arnilo/prism-tools/work work_exec config (plan 251 Task 6)", () => {
  it("work_config_bounds_reach_work_exec_and_skills", async () => {
    const requests: { timeout?: number; signal?: AbortSignal }[] = [];
    const sandbox = {
      async execFile(request: { timeout?: number; signal?: AbortSignal; onData?: (chunk: Uint8Array) => void }) {
        requests.push(request);
        request.onData?.(new TextEncoder().encode("x".repeat(100)));
        return { exitCode: 0 };
      },
    };
    let listSkills: () => readonly { name: string; instructions?: string }[] = () => [];
    const host = definePackage({
      name: "test-work-sandbox-host",
      version: "0.0.0",
      requires: { api: 2 },
      setup: (prism) => {
        prism.services.provide("work.sandbox", sandbox);
        listTools = () => prism.tools.list();
        listSkills = () => prism.skills.list();
      },
    })();
    const agent = await createAgent({
      model: { provider: "mock", model: "m" },
      packages: [host, toolsWork({ root: ROOT, work: { maxOutputBytes: 10, timeoutMs: 5000, skillsRoot: "/srv/skills" } })],
    });
    try {
      const result = await tool("work_exec").execute({ file: "python3", args: [] }, callContext("exec"));
      assert.deepEqual(result.value, { exitCode: 0, truncated: true });
      assert.equal((result.content?.[0] as { text: string } | undefined)?.text, "x".repeat(10));
      assert.equal(requests[0]?.timeout, 5000);
      assert.ok(requests[0]?.signal);
      const skills = listSkills().filter((skill) => ["docx", "xlsx", "powerpoint", "pdf"].includes(skill.name));
      assert.equal(skills.length, 4);
      for (const skill of skills)
        assert.ok(
          (skill.instructions ?? "").startsWith(`Scripts for this skill are in /srv/skills/skills/productivity/${skill.name}/scripts;`),
        );
    } finally {
      await agent.dispose();
    }
  });
});
