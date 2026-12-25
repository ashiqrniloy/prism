import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { ToolExecutionContext } from "@arnilo/prism";
import { AgentIdentity } from "../identity.js";
import {
  assertSafeArgv,
  buildGoogleWorkspaceArgv,
  buildMicrosoft365Argv,
  createCliRunner,
  createGoogleWorkspaceCliAdapter,
  createMemoryIdempotencyStore,
  createMicrosoft365CliAdapter,
  createWorkTools,
  DEFAULT_GWS_OPS,
  DEFAULT_M365_OPS,
  normalizeMailMessage,
  normalizeMailPage,
  parseCliNdjson,
  WorkToolError,
} from "../index.js";
import { resolveWorkLimits } from "../limits.js";
import type { WorkCliExecResult } from "../types.js";
import { createRecordingIdempotencyStore } from "./recording-idempotency.js";

const identity: AgentIdentity = {
  tenantId: "tenant-1",
  userId: "user-1",
  principal: { kind: "user", id: "user-1" },
  scopes: ["Mail.Read", "Mail.Send", "Calendars.ReadWrite", "Files.ReadWrite"],
  issuedAt: new Date().toISOString(),
  verified: true,
};

function ctx(idempotencyKey = "prism:tool-effect:v1:work-test"): ToolExecutionContext {
  return { sessionId: "s1", runId: "r1", toolCallId: "tc-1", idempotencyKey };
}

function fakeRunner(handler: (argv: readonly string[]) => WorkCliExecResult | Promise<WorkCliExecResult>) {
  return {
    async exec(argv: readonly string[]) {
      return handler(argv);
    },
  };
}

describe("microsoft365 argv templates", () => {
  it("builds verified CLI command shapes and rejects forbidden tokens", () => {
    assert.deepEqual(buildMicrosoft365Argv("version", {}), ["version", "--output", "json"]);
    assert.deepEqual(buildMicrosoft365Argv("mail.list", { folderName: "inbox" }), [
      "outlook",
      "message",
      "list",
      "--output",
      "json",
      "--folderName=inbox",
    ]);
    assert.deepEqual(buildMicrosoft365Argv("mail.get", { id: "msg-1" }), ["outlook", "message", "get", "--output", "json", "--id=msg-1"]);
    assert.deepEqual(buildMicrosoft365Argv("mail.send", { to: "a@contoso.com", subject: "Hi", bodyContents: "Body" }), [
      "outlook",
      "mail",
      "send",
      "--output",
      "json",
      "--to=a@contoso.com",
      "--subject=Hi",
      "--bodyContents=Body",
    ]);
    assert.deepEqual(buildMicrosoft365Argv("file.list", { webUrl: "https://contoso.sharepoint.com", folderUrl: "Shared Documents" }), [
      "file",
      "list",
      "--output",
      "json",
      "--webUrl=https://contoso.sharepoint.com",
      "--folderUrl=Shared Documents",
    ]);
    assert.throws(() => assertSafeArgv(["login"]), /Forbidden/);
    assert.throws(() => assertSafeArgv(["outlook", "mail", "send", "--debug"]), /Forbidden/);
    assert.throws(
      () =>
        buildMicrosoft365Argv("file.share", {
          webUrl: "https://contoso.sharepoint.com",
          fileId: "id",
          type: "view",
          scope: "anonymous",
        }),
      /Anonymous/,
    );
  });
});

describe("createMicrosoft365CliAdapter", () => {
  it("validates version, isolates ops, and refuses ungated todo", async () => {
    const calls: string[][] = [];
    const adapter = createMicrosoft365CliAdapter({
      binary: "/usr/bin/m365",
      identity,
      configDir: "/tmp/prism-m365-test",
      runner: fakeRunner((argv) => {
        calls.push([...argv]);
        if (argv[0] === "version") return { exitCode: 0, stdout: '"v11.7.0"', stderr: "" };
        return { exitCode: 0, stdout: "[]", stderr: "" };
      }),
    });
    assert.equal(await adapter.ensureReady(), "v11.7.0");
    await adapter.runOp("mail.list", { folderName: "inbox" });
    assert.ok(calls.some((c) => c[0] === "outlook" && c[1] === "message" && c[2] === "list"));
    await assert.rejects(() => adapter.runOp("todo.list", { listName: "Tasks" }), /not allowed/);
  });

  it("kills path: oversized stdout rejected by runner seam", async () => {
    let n = 0;
    const adapter = createMicrosoft365CliAdapter({
      binary: "/usr/bin/m365",
      identity,
      configDir: "/tmp/prism-m365-test",
      limits: { maxStdoutBytes: 16 },
      runner: {
        async exec(argv) {
          n += 1;
          if (argv[0] === "version") return { exitCode: 0, stdout: '"v11.7.0"', stderr: "" };
          throw new WorkToolError("ERR_PRISM_WORK_LIMIT", "CLI stdout exceeds byte limit");
        },
      },
    });
    await assert.rejects(() => adapter.runOp("mail.list", {}), /stdout/);
    assert.equal(n, 2);
  });
});

describe("createWorkTools", () => {
  it("draft-then-approve mail send with idempotent retry", async () => {
    const store = createMemoryIdempotencyStore();
    let approved = false;
    const sent: string[][] = [];
    const adapter = createMicrosoft365CliAdapter({
      binary: "/usr/bin/m365",
      identity,
      configDir: "/tmp/prism-m365-test",
      runner: fakeRunner((argv) => {
        if (argv[0] === "version") return { exitCode: 0, stdout: '"v11.7.0"', stderr: "" };
        sent.push([...argv]);
        return { exitCode: 0, stdout: "", stderr: "" };
      }),
    });
    const tools = createWorkTools({
      microsoft365: adapter,
      idempotencyStore: store,
      approval: { isApproved: () => approved },
      externalRecipients: { allow: (address) => address.endsWith("@contoso.com") },
    });
    const send = tools.find((tool) => tool.name === "m365_mail_draft_send")!;
    const pending = await send.execute(
      {
        to: "a@contoso.com",
        subject: "Hi",
        bodyContents: "Body",
        idempotencyKey: "op-1",
      },
      ctx(),
    );
    assert.equal((pending.value as { status: string }).status, "pending_approval");
    assert.equal(sent.filter((c) => c.includes("send")).length, 0);

    approved = true;
    const first = await send.execute(
      {
        to: "a@contoso.com",
        subject: "Hi",
        bodyContents: "Body",
        idempotencyKey: "op-1",
      },
      ctx(),
    );
    assert.equal((first.value as { status: string }).status, "executed");
    // No banner text: the kernel wraps untrusted results (UNTRUSTED_EXTERNAL_TRUST) in its envelope.
    assert.equal(first.content, undefined);
    assert.equal(first.metadata?.trust, "untrusted_external");
    const second = await send.execute(
      {
        to: "a@contoso.com",
        subject: "Hi",
        bodyContents: "Body",
        idempotencyKey: "op-1",
      },
      ctx(),
    );
    assert.equal((second.value as { status: string }).status, "duplicate");
    assert.equal(sent.filter((c) => c[1] === "mail" && c[2] === "send").length, 1);

    await assert.rejects(
      async () => send.execute({ to: "evil@external.test", subject: "x", bodyContents: "y" }, ctx()),
      /External recipient denied/,
    );
  });

  it("claims before dispatch and leaves ambiguous connector failures unknown", async () => {
    const store = createMemoryIdempotencyStore();
    let release: (() => void) | undefined;
    let calls = 0;
    const adapter = createMicrosoft365CliAdapter({
      binary: "/usr/bin/m365",
      identity,
      configDir: "/tmp/prism-m365-test",
      runner: fakeRunner(async (argv) => {
        if (argv[0] === "version") return { exitCode: 0, stdout: '"v11.7.0"', stderr: "" };
        calls += 1;
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return { exitCode: 0, stdout: "", stderr: "" };
      }),
    });
    const send = createWorkTools({
      microsoft365: adapter,
      idempotencyStore: store,
      approval: { isApproved: () => true },
      externalRecipients: { allow: () => true },
    }).find((tool) => tool.name === "m365_mail_draft_send")!;
    const args = { to: "a@contoso.com", subject: "Hi", bodyContents: "Body", idempotencyKey: "concurrent-1" };
    const first = send.execute(args, ctx());
    while (!release) await new Promise((resolve) => setTimeout(resolve, 1));
    // A replay of the same call finds its own draft running and runs nothing (plan 265 Task 4).
    const second = await send.execute(args, ctx());
    assert.equal((second.value as { status: string }).status, "duplicate");
    release?.();
    await first;
    assert.equal(calls, 1);
  });

  it("marks ambiguous connector failures unknown instead of replaying", async () => {
    const store = createRecordingIdempotencyStore();
    const adapter = createMicrosoft365CliAdapter({
      binary: "/usr/bin/m365",
      identity,
      configDir: "/tmp/prism-m365-test",
      runner: fakeRunner((argv) => {
        if (argv[0] === "version") return { exitCode: 0, stdout: '"v11.7.0"', stderr: "" };
        throw new Error("transport lost");
      }),
    });
    const send = createWorkTools({
      microsoft365: adapter,
      idempotencyStore: store,
      approval: { isApproved: () => true },
      externalRecipients: { allow: () => true },
    }).find((tool) => tool.name === "m365_mail_draft_send")!;
    const args = { to: "a@contoso.com", subject: "Hi", bodyContents: "Body", idempotencyKey: "unknown-1" };
    await assert.rejects(async () => send.execute(args, ctx()), /transport lost/);
    const unknown = await store.get({ identity, key: store.keys[0]!, op: "mail.send" });
    assert.equal(unknown?.status, "unknown");
    assert.equal(unknown?.callKey, "prism:tool-effect:v1:work-test");
    await assert.rejects(async () => send.execute(args, ctx()), /requires reconciliation/);
  });

  it("requires a configured store for approved mutations and ignores model idempotencyKey", async () => {
    let calls = 0;
    const adapter = createMicrosoft365CliAdapter({
      binary: "/usr/bin/m365",
      identity,
      configDir: "/tmp/prism-m365-test",
      runner: fakeRunner((argv) => {
        if (argv[0] === "version") return { exitCode: 0, stdout: '"v11.7.0"', stderr: "" };
        calls += 1;
        return { exitCode: 0, stdout: "", stderr: "" };
      }),
    });
    const args = { to: "a@contoso.com", subject: "Hi", bodyContents: "Body", idempotencyKey: "model-key" };
    const missingStore = createWorkTools({
      microsoft365: adapter,
      approval: { isApproved: () => true },
      externalRecipients: { allow: () => true },
    }).find((tool) => tool.name === "m365_mail_draft_send")!;
    await assert.rejects(async () => missingStore.execute(args, ctx("core-key")), /core idempotency key and store/);
    assert.equal(calls, 0);

    const store = createRecordingIdempotencyStore();
    const send = createWorkTools({
      microsoft365: adapter,
      idempotencyStore: store,
      approval: { isApproved: () => true },
      externalRecipients: { allow: () => true },
    }).find((tool) => tool.name === "m365_mail_draft_send")!;
    const executed = (await send.execute(args, ctx("core-key"))).value as { draftId: string; revision: number };
    assert.equal(await store.get({ identity, key: "model-key", op: "mail.send" }), undefined);
    // The claim is on the draft revision; the kernel key is recorded as the call that executed.
    assert.deepEqual(store.keys, [`draft:microsoft365:${executed.draftId}@${executed.revision}`]);
    const record = await store.get({ identity, key: store.keys[0]!, op: "mail.send" });
    assert.equal(record?.status, "completed");
    assert.equal(record?.callKey, "core-key");
    assert.equal(calls, 1);
  });

  it("declares every connector read as observation and every mutation as tool-managed", () => {
    const runner = fakeRunner(() => ({ exitCode: 0, stdout: "[]", stderr: "" }));
    const tools = createWorkTools({
      microsoft365: createMicrosoft365CliAdapter({
        binary: "/usr/bin/m365",
        identity,
        configDir: "/tmp/m365-effects",
        allowedOps: DEFAULT_M365_OPS,
        runner,
      }),
      googleWorkspace: createGoogleWorkspaceCliAdapter({
        binary: "/usr/bin/gws",
        identity,
        configDir: "/tmp/gws-effects",
        allowedOps: DEFAULT_GWS_OPS,
        runner,
      }),
    });
    const mutations = new Set([
      "m365_mail_draft_send",
      "m365_calendar_draft_add",
      "m365_calendar_draft_delete",
      "m365_file_draft_upload",
      "m365_file_draft_copy",
      "m365_file_draft_share",
      "m365_todo_draft_add",
      "m365_todo_draft_complete",
      "gws_mail_draft_send",
      "gws_mail_draft_reply",
      "gws_calendar_draft_add",
      "gws_calendar_draft_update",
      "gws_calendar_draft_delete",
      "gws_file_draft_upload",
      "gws_file_draft_share",
      "gws_task_draft_add",
      "gws_task_draft_complete",
      "gws_docs_draft_create",
      "gws_docs_draft_update",
      "gws_sheets_draft_create",
      "gws_sheets_draft_update",
      "gws_slides_draft_create",
      "gws_slides_draft_update",
    ]);
    for (const tool of tools) {
      assert.deepEqual(
        typeof tool.effect === "function" ? tool.effect({}, ctx()) : tool.effect,
        mutations.has(tool.name) ? { kind: "external_mutation", idempotency: "tool_managed" } : { kind: "none", idempotency: "none" },
      );
    }
  });

  it("keeps the connector tool catalog stable", () => {
    const runner = fakeRunner(() => ({ exitCode: 0, stdout: "[]", stderr: "" }));
    const names = createWorkTools({
      microsoft365: createMicrosoft365CliAdapter({
        binary: "/usr/bin/m365",
        identity,
        configDir: "/tmp/m365-catalog",
        allowedOps: DEFAULT_M365_OPS,
        runner,
      }),
      googleWorkspace: createGoogleWorkspaceCliAdapter({
        binary: "/usr/bin/gws",
        identity,
        configDir: "/tmp/gws-catalog",
        allowedOps: DEFAULT_GWS_OPS,
        runner,
      }),
    }).map((tool) => tool.name);
    assert.deepEqual(
      new Set(names),
      new Set([
        "m365_mail_list",
        "m365_mail_get",
        "m365_mail_draft_send",
        "m365_calendar_list",
        "m365_calendar_draft_add",
        "m365_calendar_draft_delete",
        "m365_mail_search",
        "m365_file_search",
        "m365_file_list",
        "m365_file_draft_upload",
        "m365_file_draft_copy",
        "m365_file_draft_share",
        "gws_mail_list",
        "gws_mail_get",
        "gws_mail_draft_send",
        "gws_calendar_list",
        "gws_calendar_draft_add",
        "gws_calendar_draft_update",
        "gws_calendar_draft_delete",
        "gws_mail_search",
        "gws_mail_draft_reply",
        "gws_file_list",
        "gws_file_draft_upload",
        "gws_file_draft_share",
        "gws_task_list",
        "gws_task_draft_add",
        "gws_task_draft_complete",
      ]),
    );
  });

  it("keeps work-tool sources below 800 lines", () => {
    for (const file of ["tools.ts", "tool-helpers.ts", "mutation.ts", "write-tool.ts", "m365-write-tools.ts", "gws-write-tools.ts"]) {
      const lines = readFileSync(new URL(`../../../src/connectors/${file}`, import.meta.url), "utf8").split("\n").length;
      assert.ok(lines <= 800, `${file} has ${lines} lines`);
    }
  });

  it("does not expose model-controlled command surface", () => {
    const adapter = createMicrosoft365CliAdapter({
      binary: "/usr/bin/m365",
      identity,
      configDir: "/tmp/prism-m365-test",
      runner: fakeRunner(() => ({ exitCode: 0, stdout: '"v1"', stderr: "" })),
    });
    const names = createWorkTools({ microsoft365: adapter }).map((tool) => tool.name);
    assert.ok(!names.some((name) => name.includes("exec") || name.includes("cli") || name.includes("raw")));
  });
});

describe("idempotency claim state", () => {
  it("claims once, enforces CAS, caps retries, and isolates owners", async () => {
    const clock = { t: 1_000 };
    const store = createMemoryIdempotencyStore({ now: () => clock.t });
    const input = { identity, key: "mutation-1", op: "mail.send" };
    const [first, second] = await Promise.all([store.begin(input), store.begin(input)]);
    const claim = first.outcome === "acquired" ? first : second;
    assert.equal(claim.outcome, "acquired");
    assert.ok(claim.record.claimToken);
    assert.equal(first.outcome === "acquired" ? second.outcome : first.outcome, "existing");

    await assert.rejects(
      () =>
        store.complete({
          ...input,
          claimToken: "stale",
          expectedVersion: claim.record.version,
          result: { draftId: "draft-1" },
        }),
      (error: WorkToolError) => error.code === "ERR_PRISM_WORK_IDEMPOTENCY_CONFLICT",
    );
    const completed = await store.complete({
      ...input,
      claimToken: claim.record.claimToken!,
      expectedVersion: claim.record.version,
      result: { draftId: "draft-1", resourceId: "resource-1" },
    });
    assert.equal(completed.status, "completed");
    assert.equal(Object.isFrozen(completed), true);
    assert.equal((await store.begin(input)).outcome, "existing");
    assert.equal(await store.get({ ...input, identity: { ...identity, tenantId: "other-tenant" } }), undefined);

    const retry = await store.begin({ ...input, key: "retry-1", maxAttempts: 2 });
    await store.fail({
      ...input,
      key: "retry-1",
      claimToken: retry.record.claimToken!,
      expectedVersion: retry.record.version,
      status: "failed_retryable",
      failure: { code: "ERR_PRISM_WORK_CREDENTIAL" },
    });
    const retryClaim = await store.begin({ ...input, key: "retry-1", maxAttempts: 2 });
    assert.equal(retryClaim.outcome, "acquired");
    await store.fail({
      ...input,
      key: "retry-1",
      claimToken: retryClaim.record.claimToken!,
      expectedVersion: retryClaim.record.version,
      status: "failed_retryable",
      failure: { code: "ERR_PRISM_WORK_CREDENTIAL" },
    });
    assert.equal((await store.begin({ ...input, key: "retry-1", maxAttempts: 2 })).outcome, "existing");
  });

  it("turns expired claims into unknown until explicit reconciliation", async () => {
    const clock = { t: 1_000 };
    const store = createMemoryIdempotencyStore({ now: () => clock.t });
    const input = { identity, key: "expired-1", op: "mail.send", claimTtlMs: 10 };
    await store.begin(input);
    clock.t += 10;
    const unknown = await store.get(input);
    assert.equal(unknown?.status, "unknown");
    assert.equal((await store.begin(input)).outcome, "existing");
    const resolved = await store.resolveUnknown({ ...input, expectedVersion: unknown?.version, status: "failed_terminal" });
    assert.equal(resolved.status, "failed_terminal");
    await assert.rejects(() => store.begin({ ...input, key: "x".repeat(2_049) }), /bounded/);
  });
});

describe("google-workspace argv templates", () => {
  it("builds verified gws command shapes and rejects auth/schema/anyone", () => {
    assert.deepEqual(buildGoogleWorkspaceArgv("version", {}), ["--version"]);
    assert.deepEqual(buildGoogleWorkspaceArgv("mail.list", { q: "is:unread" }), [
      "gmail",
      "users",
      "messages",
      "list",
      "--params",
      '{"userId":"me","q":"is:unread","fields":"messages(id,threadId,snippet),nextPageToken"}',
    ]);
    assert.deepEqual(buildGoogleWorkspaceArgv("mail.send", { to: "a@example.com", subject: "Hi", body: "Body" }), [
      "gmail",
      "+send",
      "--to",
      "a@example.com",
      "--subject",
      "Hi",
      "--body",
      "Body",
    ]);
    assert.deepEqual(
      buildGoogleWorkspaceArgv("calendar.add", {
        summary: "Standup",
        start: "2026-06-17T09:00:00Z",
        end: "2026-06-17T09:30:00Z",
      }),
      [
        "calendar",
        "events",
        "insert",
        "--params",
        '{"calendarId":"primary"}',
        "--json",
        '{"summary":"Standup","start":{"dateTime":"2026-06-17T09:00:00Z"},"end":{"dateTime":"2026-06-17T09:30:00Z"}}',
      ],
    );
    assert.ok(buildGoogleWorkspaceArgv("file.list", { pageAll: "true" }).includes("--page-all"));
    assert.deepEqual(
      buildGoogleWorkspaceArgv("docs.update", {
        documentId: "doc-1",
        replaceAllText: { containsText: "old", replaceText: "new" },
        insertText: { locationIndex: 1, text: "intro" },
      }),
      [
        "docs",
        "documents",
        "batchUpdate",
        "--params",
        '{"documentId":"doc-1"}',
        "--json",
        '{"requests":[{"replaceAllText":{"containsText":{"text":"old"},"replaceText":"new"}},{"insertText":{"location":{"index":1},"text":"intro"}}]}',
      ],
    );
    assert.deepEqual(buildGoogleWorkspaceArgv("sheets.update", { spreadsheetId: "sheet-1", range: "Sheet1!A1", values: [["=1+1"]] }), [
      "sheets",
      "spreadsheets",
      "values",
      "update",
      "--params",
      '{"spreadsheetId":"sheet-1","range":"Sheet1!A1","valueInputOption":"RAW"}',
      "--json",
      '{"values":[["=1+1"]]}',
    ]);
    assert.deepEqual(
      buildGoogleWorkspaceArgv("slides.update", { presentationId: "slide-1", insertText: { objectId: "shape-1", text: "Hello" } }),
      [
        "slides",
        "presentations",
        "batchUpdate",
        "--params",
        '{"presentationId":"slide-1"}',
        "--json",
        '{"requests":[{"insertText":{"objectId":"shape-1","text":"Hello"}}]}',
      ],
    );
    assert.throws(() => buildGoogleWorkspaceArgv("docs.update", { documentId: "doc-1", requests: [] }), /not allowed/);
    assert.throws(() => assertSafeArgv(["auth", "login"]), /Forbidden/);
    assert.throws(() => assertSafeArgv(["schema", "drive.files.list"]), /Forbidden/);
    assert.throws(
      () =>
        buildGoogleWorkspaceArgv("file.share", {
          fileId: "f1",
          type: "anyone",
        }),
      /Anonymous/,
    );
  });
});

describe("createGoogleWorkspaceCliAdapter", () => {
  it("validates version, isolates ops, refuses ungated docs, parses NDJSON", async () => {
    const calls: string[][] = [];
    const adapter = createGoogleWorkspaceCliAdapter({
      binary: "/usr/bin/gws",
      identity,
      configDir: "/tmp/prism-gws-test",
      runner: fakeRunner((argv) => {
        calls.push([...argv]);
        if (argv[0] === "--version") return { exitCode: 0, stdout: "0.22.5\n", stderr: "" };
        if (argv.includes("--page-all")) {
          return {
            exitCode: 0,
            stdout: '{"files":[{"id":"a","name":"A"}]}\n{"files":[{"id":"b","name":"B"}]}\n',
            stderr: "",
          };
        }
        return { exitCode: 0, stdout: '{"messages":[{"id":"m1","snippet":"hi"}]}', stderr: "" };
      }),
    });
    assert.equal(await adapter.ensureReady(), "0.22.5");
    await adapter.runOp("mail.list", { q: "is:unread" });
    assert.ok(calls.some((c) => c[0] === "gmail" && c[2] === "messages" && c[3] === "list"));
    await assert.rejects(() => adapter.runOp("docs.create", { title: "x" }), /not allowed/);
    const listed = (await adapter.runOp("file.list", { pageAll: "true" })) as { files: unknown[]; truncated?: boolean };
    assert.equal(listed.files.length, 2);
    assert.equal(listed.truncated, undefined);
  });
});

describe("shared result parity", () => {
  it("normalizes M365 and GWS mail pages to the same shape keys", () => {
    const m365 = normalizeMailPage("microsoft365", { value: [{ id: "1", subject: "A", bodyPreview: "p" }] });
    const gws = normalizeMailPage("google-workspace", { messages: [{ id: "2", snippet: "p" }] });
    assert.equal(m365.untrusted, true);
    assert.equal(gws.untrusted, true);
    assert.equal(m365.items[0]?.subject, "A");
    assert.equal(gws.items[0]?.preview, "p");
    assert.equal(m365.items[0]?.provider, "microsoft365");
    assert.equal(gws.items[0]?.provider, "google-workspace");
  });

  it("gws draft-then-approve mail send with shared idempotency store", async () => {
    const store = createMemoryIdempotencyStore();
    let approved = false;
    const sent: string[][] = [];
    const adapter = createGoogleWorkspaceCliAdapter({
      binary: "/usr/bin/gws",
      identity,
      configDir: "/tmp/prism-gws-test",
      runner: fakeRunner((argv) => {
        if (argv[0] === "--version") return { exitCode: 0, stdout: "0.22.5", stderr: "" };
        sent.push([...argv]);
        return { exitCode: 0, stdout: '{"id":"msg-1"}', stderr: "" };
      }),
    });
    const tools = createWorkTools({
      googleWorkspace: adapter,
      idempotencyStore: store,
      approval: { isApproved: () => approved },
      externalRecipients: { allow: (address) => address.endsWith("@example.com") },
    });
    const send = tools.find((tool) => tool.name === "gws_mail_draft_send")!;
    const pending = await send.execute(
      {
        to: "a@example.com",
        subject: "Hi",
        body: "Body",
        idempotencyKey: "gws-1",
      },
      ctx(),
    );
    assert.equal((pending.value as { status: string }).status, "pending_approval");
    approved = true;
    const first = await send.execute(
      {
        to: "a@example.com",
        subject: "Hi",
        body: "Body",
        idempotencyKey: "gws-1",
      },
      ctx(),
    );
    assert.equal((first.value as { status: string }).status, "executed");
    const second = await send.execute(
      {
        to: "a@example.com",
        subject: "Hi",
        body: "Body",
        idempotencyKey: "gws-1",
      },
      ctx(),
    );
    assert.equal((second.value as { status: string }).status, "duplicate");
    assert.equal(sent.filter((c) => c[1] === "+send").length, 1);
  });

  it("parseCliNdjson rejects oversize page streams", () => {
    const limits = resolveWorkLimits({ maxPaginationPages: 2 });
    assert.throws(() => parseCliNdjson("1\n2\n3\n", limits), /pagination/);
  });
});

describe("connector token wiring (per-identity, fail-closed)", () => {
  function capturingRunner(captured: { argv: readonly string[]; env?: Readonly<Record<string, string>> }[]) {
    return {
      async exec(argv: readonly string[], options?: { env?: Readonly<Record<string, string>> }) {
        captured.push({ argv, env: options?.env });
        return { exitCode: 0, stdout: JSON.stringify({ value: ["ok"] }), stderr: "" };
      },
    };
  }

  it("injects the per-identity token into env, never argv", async () => {
    const captured: { argv: readonly string[]; env?: Readonly<Record<string, string>> }[] = [];
    let seenIdentity: AgentIdentity | undefined;
    const adapter = createMicrosoft365CliAdapter({
      binary: "/usr/bin/m365",
      identity,
      configDir: "/tmp/cfg",
      runner: capturingRunner(captured),
      tokenProvider: {
        tokenEnv(id) {
          seenIdentity = id;
          return { M365_ACCESSTOKEN: "secret-token" };
        },
      },
    });
    await adapter.runOp("mail.list", { folderName: "inbox" });
    assert.equal(seenIdentity?.userId, "user-1");
    const opCall = captured.at(-1)!;
    assert.equal(opCall.env?.M365_ACCESSTOKEN, "secret-token");
    // Token must never appear in argv (nor model context).
    assert.ok(captured.every(({ argv }) => !argv.includes("secret-token")));
  });

  it("fails closed when the token is revoked/unavailable, before any exec", async () => {
    const captured: { argv: readonly string[]; env?: Readonly<Record<string, string>> }[] = [];
    const adapter = createMicrosoft365CliAdapter({
      binary: "/usr/bin/m365",
      identity,
      configDir: "/tmp/cfg",
      runner: capturingRunner(captured),
      tokenProvider: { tokenEnv: () => undefined },
    });
    await assert.rejects(
      () => adapter.runOp("mail.list", {}),
      (error: WorkToolError) => error.code === "ERR_PRISM_WORK_CREDENTIAL",
    );
    assert.equal(captured.length, 0);
  });

  it("runs without a token provider when the host uses another auth seam", async () => {
    const captured: { argv: readonly string[]; env?: Readonly<Record<string, string>> }[] = [];
    const adapter = createGoogleWorkspaceCliAdapter({
      binary: "/usr/bin/gws",
      identity,
      configDir: "/tmp/cfg",
      runner: capturingRunner(captured),
    });
    await adapter.runOp("mail.list", {});
    assert.ok(captured.length > 0);
    assert.equal(captured.at(-1)!.env, undefined);
  });
});

describe("createCliRunner subprocess isolation (plan 020 Task 3)", () => {
  const CONFIG_DIR = `${tmpdir()}/prism-work-cfg-${process.pid}`;

  it("ambient canary: unrelated host env never reaches the exec seam, and explicit maps and tokens do", async () => {
    process.env.PRISM_PROOF_SECRET = "host-secret";
    try {
      const seen: NodeJS.ProcessEnv[] = [];
      const runner = createCliRunner({
        binary: "/usr/bin/m365",
        configDir: CONFIG_DIR,
        env: { LANG: "C.UTF-8", EXTRA_ALLOWED: "x" },
        exec: async (_argv, opts) => {
          seen.push(opts.env);
          return { exitCode: 0, stdout: "ok", stderr: "" };
        },
      });
      const result = await runner.exec(["version"], { env: { M365_ACCESSTOKEN: "s3cret" } });
      assert.equal(result.exitCode, 0);
      const env = seen[0]!;
      assert.equal(env.PRISM_PROOF_SECRET, undefined, "ambient secret must not reach the seam");
      assert.equal(env.HOME, CONFIG_DIR, "HOME forced to the isolated configDir");
      assert.equal(env.CLIMICROSOFT365_DISABLETELEMETRY, "1", "telemetry disable forced");
      assert.equal(env.LANG, "C.UTF-8", "explicit host allow-list reaches the child");
      assert.equal(env.EXTRA_ALLOWED, "x");
      assert.equal(env.M365_ACCESSTOKEN, "s3cret", "late-bound per-identity token reaches the child");
      if (process.env.PATH) assert.equal(env.PATH, process.env.PATH, "canonical PATH passes through");
      // A second ambient set later still cannot leak (base env is captured once at construction).
      process.env.PRISM_PROOF_SECRET_2 = "also-secret";
      await runner.exec(["version"]);
      assert.equal(seen[1]!.PRISM_PROOF_SECRET_2, undefined);
    } finally {
      delete process.env.PRISM_PROOF_SECRET;
      delete process.env.PRISM_PROOF_SECRET_2;
    }
  });

  it("ambient canary: a real child inherits only the isolated environment", async () => {
    process.env.PRISM_PROOF_SECRET = "host-secret";
    try {
      const runner = createCliRunner({ binary: process.execPath, configDir: CONFIG_DIR });
      const result = await runner.exec([
        "-e",
        "console.log(JSON.stringify({ secret: process.env.PRISM_PROOF_SECRET ?? null, home: process.env.HOME, telemetry: process.env.CLIMICROSOFT365_DISABLETELEMETRY }))",
      ]);
      assert.equal(result.exitCode, 0);
      const out = JSON.parse(result.stdout) as { secret: string | null; home: string; telemetry: string };
      assert.equal(out.secret, null, "ambient secret must not reach the real child");
      assert.equal(out.home, CONFIG_DIR, "HOME forced to the isolated configDir");
      assert.equal(out.telemetry, "1");
    } finally {
      delete process.env.PRISM_PROOF_SECRET;
    }
  });

  it("rejects relative, empty, NUL, reserved, duplicate, and over-cap env inputs before spawn", async () => {
    const ENV = (code: string) => (e: unknown) => e instanceof WorkToolError && e.code === code;
    assert.throws(() => createCliRunner({ binary: "", configDir: CONFIG_DIR }), ENV("ERR_PRISM_WORK_BINARY"));
    assert.throws(() => createCliRunner({ binary: "m365", configDir: CONFIG_DIR }), ENV("ERR_PRISM_WORK_BINARY"));
    assert.throws(() => createCliRunner({ binary: "/usr/bin/m365\0x", configDir: CONFIG_DIR }), ENV("ERR_PRISM_WORK_BINARY"));
    assert.throws(() => createCliRunner({ binary: "/usr/bin/m365", configDir: "" }), ENV("ERR_PRISM_WORK_CONFIG"));
    assert.throws(() => createCliRunner({ binary: "/usr/bin/m365", configDir: "tmp/x" }), ENV("ERR_PRISM_WORK_CONFIG"));
    assert.throws(() => createCliRunner({ binary: "/usr/bin/m365", configDir: `${CONFIG_DIR}\0y` }), ENV("ERR_PRISM_WORK_CONFIG"));
    const envs: Array<Record<string, string>> = [
      { "A\0B": "x" },
      { A: "x\0y" },
      { "1FOO": "x" },
      { "A-B": "x" },
      { TOKEN_X: "1", token_x: "2" },
      { HOME: "/evil" },
      { home: "/evil" },
      { CLIMICROSOFT365_DISABLETELEMETRY: "0" },
    ];
    for (const env of envs) {
      assert.throws(() => createCliRunner({ binary: "/usr/bin/m365", configDir: CONFIG_DIR, env }), ENV("ERR_PRISM_WORK_ENV"));
    }
    const many = Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`K${i}`, "v"]));
    assert.throws(() => createCliRunner({ binary: "/usr/bin/m365", configDir: CONFIG_DIR, env: many }), ENV("ERR_PRISM_WORK_LIMIT"));
    assert.throws(
      () => createCliRunner({ binary: "/usr/bin/m365", configDir: CONFIG_DIR, env: { BIG: "x".repeat(70 * 1024) } }),
      ENV("ERR_PRISM_WORK_LIMIT"),
    );
    // Per-call token layer is validated the same way, before any exec.
    const runner = createCliRunner({
      binary: "/usr/bin/m365",
      configDir: CONFIG_DIR,
      exec: async () => ({ exitCode: 0, stdout: "ok", stderr: "" }),
    });
    await assert.rejects(() => runner.exec(["x"], { env: { HOME: "/evil" } }), ENV("ERR_PRISM_WORK_ENV"));
    await assert.rejects(() => runner.exec(["x"], { env: { M365_ACCESSTOKEN: "a", m365_accesstoken: "b" } }), ENV("ERR_PRISM_WORK_ENV"));
    await assert.rejects(
      () => runner.exec(["x"], { env: Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`T${i}`, "v"])) }),
      ENV("ERR_PRISM_WORK_LIMIT"),
    );
  });

  it("captures many chunks linearly with exact bytes/order, tracks stdout/stderr separately, and kills over the cap", async () => {
    const runner = createCliRunner({ binary: process.execPath, configDir: CONFIG_DIR });
    const many = await runner.exec(["-e", "for (let i = 0; i < 20000; i++) process.stdout.write('ab')"]);
    assert.equal(many.exitCode, 0);
    assert.equal(many.stdout.length, 40000);
    assert.equal(many.stdout.slice(0, 4), "abab");
    assert.equal(many.stdout.slice(-4), "abab");
    const both = await runner.exec(["-e", "process.stdout.write('out'); process.stderr.write('err')"]);
    assert.equal(both.stdout, "out");
    assert.equal(both.stderr, "err");
    const over = createCliRunner({ binary: process.execPath, configDir: CONFIG_DIR, limits: { maxStdoutBytes: 64 } });
    await assert.rejects(
      () => over.exec(["-e", "process.stdout.write('x'.repeat(4096))"]),
      (e: unknown) => e instanceof WorkToolError && e.code === "ERR_PRISM_WORK_LIMIT",
    );
  });
});

function b64url(text: string): string {
  return Buffer.from(text, "utf8").toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

describe("mail bodies and recipients (plan 251 Task 3)", () => {
  it("graph_message_keeps_body_and_recipients", () => {
    const message = normalizeMailMessage("microsoft365", {
      id: "1",
      subject: "Q4",
      bodyPreview: "prev",
      body: { contentType: "text", content: "FULL BODY TEXT" },
      from: { emailAddress: { address: "a@x" } },
      toRecipients: [{ emailAddress: { address: "b@x" } }],
      ccRecipients: [{ emailAddress: { address: "c@x" } }],
      receivedDateTime: "2026-12-01T10:00:00Z",
    });
    assert.equal(message.body, "FULL BODY TEXT");
    assert.equal(message.bodyTruncated, undefined);
    assert.deepEqual(message.to, ["b@x"]);
    assert.deepEqual(message.cc, ["c@x"]);
    assert.equal(message.subject, "Q4");
    assert.equal(message.from, "a@x");
    assert.equal(message.preview, "prev");
    assert.equal(message.untrusted, true);
  });

  it("graph html body is converted to text", () => {
    const message = normalizeMailMessage("microsoft365", {
      id: "1",
      body: { contentType: "html", content: "<p>Hello&nbsp;<b>there</b></p><p>Line &amp; two</p>" },
    });
    assert.equal(message.body, "Hello there\nLine & two");
  });

  it("gmail_message_reads_headers_and_body", () => {
    const message = normalizeMailMessage("google-workspace", {
      id: "1",
      snippet: "prev",
      internalDate: "1700000000000",
      payload: {
        headers: [
          { name: "Subject", value: "Q4" },
          { name: "From", value: "a@x" },
        ],
        body: { data: "RlVMTA" },
      },
    });
    assert.equal(message.subject, "Q4");
    assert.equal(message.from, "a@x");
    assert.equal(message.body, "FULL");
    assert.equal(message.preview, "prev");
    assert.equal(message.receivedAt, new Date(1_700_000_000_000).toISOString());
  });

  it("gmail headers are case-insensitive and the Date header wins over internalDate", () => {
    const message = normalizeMailMessage("google-workspace", {
      id: "1",
      internalDate: "1700000000000",
      payload: {
        headers: [
          { name: "SUBJECT", value: "S" },
          { name: "to", value: "b@x, c@x" },
          { name: "Cc", value: "d@x" },
          { name: "date", value: "Tue, 14 Nov 2023 22:13:20 +0000" },
        ],
      },
    });
    assert.equal(message.subject, "S");
    assert.deepEqual(message.to, ["b@x", "c@x"]);
    assert.deepEqual(message.cc, ["d@x"]);
    assert.equal(message.receivedAt, "Tue, 14 Nov 2023 22:13:20 +0000");
    assert.equal(message.body, undefined);
  });

  it("gmail_multipart_prefers_text_plain", () => {
    const message = normalizeMailMessage("google-workspace", {
      id: "1",
      payload: {
        mimeType: "multipart/mixed",
        parts: [
          {
            mimeType: "multipart/alternative",
            parts: [
              { mimeType: "text/html", body: { data: b64url("<p>HTML version</p>") } },
              { mimeType: "text/plain", body: { data: b64url("Plain version ✓") } },
            ],
          },
          { mimeType: "application/pdf", filename: "a.pdf", body: { attachmentId: "att" } },
        ],
      },
    });
    assert.equal(message.body, "Plain version ✓");
  });

  it("gmail html-only mail is converted to text", () => {
    const message = normalizeMailMessage("google-workspace", {
      id: "1",
      payload: {
        mimeType: "multipart/alternative",
        parts: [{ mimeType: "text/html", body: { data: b64url("<div>One</div><div>Two</div>") } }],
      },
    });
    assert.equal(message.body, "One\nTwo");
  });

  it("html_body_is_converted_to_text_and_drops_scripts", () => {
    const html = [
      "<html><head><style>p { color: red }</style><title>t</title></head><body>",
      "<script>alert('x')</script><!-- hidden comment -->",
      "<p>First&#33; &lt;tag&gt; &#x263A;</p>",
      "<ul><li>a</li><li>b</li></ul>",
      "Line<br>break<BR/>again",
      "<table><tr><td>c1</td><td>c2</td></tr></table>",
      "<SCRIPT type='x'>evil()</SCRIPT>",
      "tail   with    spaces</body></html>",
    ].join("");
    const message = normalizeMailMessage("microsoft365", { id: "1", body: { contentType: "HTML", content: html } });
    const body = message.body ?? "";
    assert.ok(!body.includes("alert"), body);
    assert.ok(!body.includes("evil"), body);
    assert.ok(!body.includes("color"), body);
    assert.ok(!body.includes("hidden comment"), body);
    assert.ok(!body.replace("<tag>", "").includes("<"), body);
    assert.ok(body.startsWith("First!"), body);
    assert.ok(body.includes("First! <tag> ☺"), body);
    assert.ok(body.includes("a\nb"), body);
    assert.ok(body.includes("Line\nbreak\nagain"), body);
    assert.ok(body.includes("c1c2"), body);
    assert.ok(body.endsWith("tail with spaces"), body);
  });

  it("html conversion stays linear on hostile input", () => {
    const hostile = "<".repeat(200_000) + "<script>".repeat(50_000) + "&amp".repeat(50_000);
    const started = performance.now();
    const message = normalizeMailMessage("microsoft365", { id: "1", body: { contentType: "html", content: hostile } });
    assert.ok(performance.now() - started < 1_000);
    assert.equal(typeof message.body, "string");
  });

  it("body_is_truncated_at_the_limit_on_a_utf8_boundary", () => {
    // "é" is two UTF-8 bytes: a 5-byte cap must stop after two characters, not split the third.
    const message = normalizeMailMessage("microsoft365", { id: "1", body: { contentType: "text", content: "ééééé" } }, undefined, {
      maxBodyBytes: 5,
    });
    assert.equal(message.body, "éé");
    assert.equal(message.bodyTruncated, true);
    const exact = normalizeMailMessage("microsoft365", { id: "1", body: { contentType: "text", content: "éé" } }, undefined, {
      maxBodyBytes: 4,
    });
    assert.equal(exact.body, "éé");
    assert.equal(exact.bodyTruncated, undefined);
  });

  it("mail get tools apply limits.maxMailBodyBytes", async () => {
    const adapter = createMicrosoft365CliAdapter({
      binary: "/usr/bin/m365",
      identity,
      configDir: "/tmp/prism-m365-test",
      runner: fakeRunner((argv) => {
        if (argv[0] === "version") return { exitCode: 0, stdout: '"v11.7.0"', stderr: "" };
        return { exitCode: 0, stdout: JSON.stringify({ id: "m1", body: { contentType: "text", content: "x".repeat(100) } }), stderr: "" };
      }),
    });
    const tools = createWorkTools({ microsoft365: adapter, limits: { maxMailBodyBytes: 10 } });
    const get = tools.find((tool) => tool.name === "m365_mail_get");
    assert.ok(get);
    const result = await get.execute({ id: "m1" }, ctx());
    const value = result.value as { body?: string; bodyTruncated?: boolean };
    assert.equal(value.body, "x".repeat(10));
    assert.equal(value.bodyTruncated, true);
    assert.equal(resolveWorkLimits().maxMailBodyBytes, 65_536);
  });

  it("list_results_carry_no_body", () => {
    const page = normalizeMailPage("microsoft365", {
      value: [
        { id: "1", subject: "A", body: { contentType: "text", content: "FULL" }, toRecipients: [{ emailAddress: { address: "b@x" } }] },
      ],
    });
    assert.equal(page.items[0]?.body, undefined);
    assert.deepEqual(page.items[0]?.to, ["b@x"]);
    const gmail = normalizeMailPage("google-workspace", { messages: [{ id: "2", payload: { body: { data: "RlVMTA" } } }] });
    assert.equal(gmail.items[0]?.body, undefined);
  });

  it("gmail_get_argv_requests_full_payload", () => {
    assert.deepEqual(buildGoogleWorkspaceArgv("mail.get", { id: "m1" }), [
      "gmail",
      "users",
      "messages",
      "get",
      "--params",
      '{"userId":"me","id":"m1","format":"full","fields":"id,threadId,snippet,internalDate,labelIds,payload(partId,mimeType,filename,headers,body,parts)"}',
    ]);
  });
});
