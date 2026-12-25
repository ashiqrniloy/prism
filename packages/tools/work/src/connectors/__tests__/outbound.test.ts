import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { JsonObject } from "@arnilo/prism";
import { createLocalWorkFilesystem } from "../../tools/local-filesystem.js";
import { createMemoryWorkDraftStore } from "../drafts.js";
import {
  createGoogleWorkspaceCliAdapter,
  createMemoryIdempotencyStore,
  createWorkTools,
  identityKey,
  type WorkCliRunner,
  type WorkOutboundDecision,
  type WorkOutboundInput,
  type WorkOutboundInspector,
} from "../index.js";
import { WORK_MUTATING_TOOL_NAMES, writeToolRequirements } from "../tools.js";
import { CORP_ONLY, harness, IDENTITY, MAIL, type ToolCallScript, type Workplace, workplace } from "./write-fixture.js";

const SEND = "m365_mail_draft_send";
const mailCall = (args: JsonObject = MAIL) => [[["c1", SEND, args]]] as const;

let place: Workplace;
beforeEach(() => {
  place = workplace();
});
afterEach(() => place.close());

/** A `work.outbound` service that records its inputs. */
function inspector(answer: (input: WorkOutboundInput, signal: AbortSignal) => unknown = () => ({ action: "allow" })) {
  const seen: WorkOutboundInput[] = [];
  const service: WorkOutboundInspector = {
    inspect: (input, signal) => {
      seen.push(input);
      return answer(input, signal) as WorkOutboundDecision;
    },
  };
  return { seen, service };
}

function services(approval: "service" | "kernel", outbound?: WorkOutboundInspector) {
  const drafts = createMemoryWorkDraftStore();
  const all = {
    "work.recipients": CORP_ONLY,
    "work.drafts": drafts,
    ...(outbound ? { "work.outbound": outbound } : {}),
    ...(approval === "service" ? { "work.idempotency": createMemoryIdempotencyStore(), "work.approval": { isApproved: () => true } } : {}),
  };
  const statusOf = async (record: JsonObject | undefined) =>
    (await drafts.getDraft({ draftId: String(record?.draftId), identity: IDENTITY }))?.status;
  return { all, statusOf };
}

describe("the outbound content check", () => {
  for (const approval of ["service", "kernel"] as const) {
    test(`outbound_deny_sends_nothing (${approval})`, async () => {
      const check = inspector(({ text }) =>
        text?.includes("SECRET") ? { action: "deny", reason: `card\n${"number ".repeat(60)}` } : { action: "allow" },
      );
      const { all, statusOf } = services(approval, check.service);
      const h = await harness(place, { approval, ui: true, calls: mailCall(), services: all });
      await h.run();
      expect(check.seen).toHaveLength(1);
      expect(place.sends()).toEqual([]);
      const result = h.results()[0];
      const refusal = approval === "kernel" ? (result?.value as JsonObject) : (result?.error as unknown as JsonObject);
      expect(refusal.code).toBe("ERR_PRISM_WORK_POLICY");
      const message = String(refusal.message);
      expect(message).toStartWith("outbound content refused: card number number");
      expect(message.replace("outbound content refused: ", "").replace("; the draft was not sent", "").length).toBeLessThanOrEqual(200);
      const [record] = h.mutations();
      expect(record).toMatchObject({ status: "refused", failureCode: "ERR_PRISM_WORK_POLICY" });
      expect(await statusOf(record)).toBe("rejected");
      await h.agent.dispose();
    });

    test(`outbound_throw_timeout_and_a_bad_answer_deny (${approval})`, async () => {
      const cases: readonly (readonly [string, () => unknown])[] = [
        ["the check failed", () => Promise.reject(new Error("SECRET quoted"))],
        [
          "the check failed",
          () => {
            throw new Error("SECRET quoted");
          },
        ],
        ["the check timed out after 30ms", () => new Promise(() => undefined)],
        ["the check gave no valid answer", () => undefined],
        ["the check gave no valid answer", () => ({ action: "ALLOW" })],
        ["the check gave no valid answer", () => ({ action: "deny" })],
      ];
      for (const [reason, answer] of cases) {
        const { all, statusOf } = services(approval, inspector(answer).service);
        const h = await harness(place, {
          approval,
          ui: true,
          calls: mailCall({ ...MAIL, subject: "Q4", bodyContents: "numbers" }),
          services: all,
          connectorConfig: { outboundTimeoutMs: 30 },
        });
        await h.run();
        const result = h.results()[0];
        expect(JSON.stringify(result)).toContain(`outbound content refused: ${reason}`);
        expect(JSON.stringify(h.rows)).not.toContain("SECRET quoted");
        const [record] = h.mutations();
        expect(record?.status).toBe("refused");
        expect(await statusOf(record)).toBe("rejected");
        await h.agent.dispose();
      }
      expect(place.sends()).toEqual([]);
    });
  }

  test("an_abort_during_the_check_is_known_not_to_have_sent", async () => {
    const stop = new AbortController();
    const check = inspector((_input, signal) => {
      stop.abort();
      expect(signal.aborted).toBe(true);
      return { action: "allow" };
    });
    const drafts = createMemoryWorkDraftStore();
    const { send, sent } = gwsUpload({ outbound: check.service, drafts });
    const failure = await send({ name: "q4.txt", sandboxPath: "q4.txt" }, stop.signal).catch((error: unknown) => error);
    expect(failure).toMatchObject({ code: "ERR_PRISM_WORK_POLICY" });
    expect(sent).toEqual([]);
    // The outcome is recorded although the call's own signal is aborted.
    const draftId = `call_${createHash("sha256")
      .update(`${identityKey(IDENTITY)}\0file.add\0k`)
      .digest("hex")
      .slice(0, 32)}`;
    expect(drafts.getDraft({ draftId, identity: IDENTITY })?.status).toBe("rejected");
  });

  test("a_refused_ask_and_a_dry_run_never_reach_the_check", async () => {
    const check = inspector();
    const h = await harness(place, {
      ui: false,
      calls: [
        [
          ["c1", SEND, MAIL],
          ["c2", SEND, { ...MAIL, dryRun: true }],
        ],
      ],
      services: services("kernel", check.service).all,
    });
    await h.run();
    expect(check.seen).toEqual([]);
    await h.agent.dispose();
  });

  test("every_sending_op_is_checked_with_all_it_sends", async () => {
    writeFileSync(join(place.root, "q4.txt"), "bytes");
    const site = "https://corp.sharepoint.com/sites/a";
    const calls: readonly (readonly [ToolCallScript[1], JsonObject, Partial<WorkOutboundInput>])[] = [
      [
        SEND,
        { ...MAIL, cc: "bob@corp.example" },
        { subject: MAIL.subject, text: MAIL.bodyContents, recipients: ["alice@corp.example", "bob@corp.example"] },
      ],
      [
        "gws_mail_draft_send",
        { to: "alice@corp.example", subject: "S", body: "<b>B</b>", from: "me@corp.example" },
        { subject: "S", text: "<b>B</b>", target: { to: "alice@corp.example", from: "me@corp.example" } },
      ],
      [
        "m365_calendar_draft_add",
        { subject: "S", start: "2027-01-01T10:00:00Z", end: "2027-01-01T11:00:00Z", calendarName: "Team" },
        { subject: "S", target: { start: "2027-01-01T10:00:00Z", end: "2027-01-01T11:00:00Z", calendarName: "Team" } },
      ],
      [
        "gws_calendar_draft_add",
        { summary: "S", start: "2027-01-01T10:00:00Z", end: "2027-01-01T11:00:00Z", attendees: [{ email: "eve@corp.example" }] },
        {
          subject: "S",
          recipients: ["eve@corp.example"],
          target: { start: "2027-01-01T10:00:00Z", end: "2027-01-01T11:00:00Z", attendees: [{ email: "eve@corp.example" }] },
        },
      ],
      [
        "gws_mail_draft_reply",
        { messageId: "m1", body: "Thanks" },
        { subject: "Re: Q4", text: "Thanks", recipients: ["alice@corp.example"], target: { messageId: "m1", to: "alice@corp.example" } },
      ],
      [
        "gws_calendar_draft_update",
        { eventId: "e1", summary: "S2" },
        { subject: "S2", recipients: ["bob@corp.example"], target: { eventId: "e1", guests: ["bob@corp.example"] } },
      ],
      ["gws_calendar_draft_delete", { eventId: "e1" }, { recipients: ["bob@corp.example"], target: { eventId: "e1" } }],
      ["m365_calendar_draft_delete", { eventId: "e2" }, { recipients: ["bob@corp.example"], target: { eventId: "e2" } }],
      [
        "m365_file_draft_copy",
        { webUrl: site, sourceUrl: "/a.txt", targetUrl: "/b" },
        { target: { webUrl: site, sourceUrl: "/a.txt", targetUrl: "/b" } },
      ],
      [
        "m365_file_draft_share",
        { webUrl: site, fileId: "f1", type: "view" },
        { target: { webUrl: site, fileId: "f1", type: "view", scope: "organization" } },
      ],
      [
        "gws_file_draft_share",
        { fileId: "f1", type: "domain", role: "writer", domain: "corp.example" },
        { recipients: ["corp.example"], target: { fileId: "f1", type: "domain", role: "writer", domain: "corp.example" } },
      ],
      ["gws_file_draft_upload", { name: "Q4", sandboxPath: "q4.txt" }, { target: { name: "Q4" } }],
      ["m365_todo_draft_add", { title: "T", listName: "Tasks" }, { subject: "T", target: { listName: "Tasks" } }],
      ["gws_task_draft_add", { title: "T" }, { subject: "T" }],
      ["gws_docs_draft_create", { title: "T" }, { subject: "T" }],
      [
        "gws_docs_draft_update",
        { documentId: "d1", replaceAllText: { containsText: "old", replaceText: "new" }, insertText: { locationIndex: 1, text: "more" } },
        { text: "old\nnew\n1\nmore", target: { documentId: "d1" } },
      ],
      ["gws_sheets_draft_create", { title: "T" }, { subject: "T" }],
      [
        "gws_sheets_draft_update",
        {
          spreadsheetId: "s1",
          range: "A1",
          values: [
            ["a", "b"],
            ["c", "d"],
          ],
        },
        { text: "a\tb\nc\td", target: { spreadsheetId: "s1", range: "A1" } },
      ],
      ["gws_slides_draft_create", { title: "T" }, { subject: "T" }],
      [
        "gws_slides_draft_update",
        { presentationId: "p1", insertText: { objectId: "o1", text: "hi" } },
        { text: "o1\nhi", target: { presentationId: "p1" } },
      ],
    ];
    place.answer("gmail users messages get", {
      threadId: "t1",
      payload: {
        headers: [
          { name: "From", value: "Alice <alice@corp.example>" },
          { name: "Subject", value: "Q4" },
        ],
      },
    });
    place.answer("calendar events get", { id: "e1", summary: "S", attendees: [{ email: "bob@corp.example" }] });
    place.answer("outlook event get", { id: "e2", isOrganizer: true, attendees: [{ emailAddress: { address: "bob@corp.example" } }] });
    const check = inspector();
    const { m365_todo, google } = gatedOps();
    const h = await harness(place, {
      ui: true,
      calls: calls.map(([name, args], i) => [[`c${i}`, name, args] as const]),
      services: services("kernel", check.service).all,
      connectorConfig: { ...opened(place, m365_todo, google) },
    });
    await h.run();
    expect(h.results().map((result) => (result.value as JsonObject | undefined)?.status)).toEqual(calls.map(() => "executed"));
    expect(check.seen).toHaveLength(calls.length);
    calls.forEach(([, , expected], i) => {
      expect(check.seen[i]).toMatchObject(expected as object);
    });
    // No host path reaches the check outside the attachment.
    expect(JSON.stringify(check.seen.map(({ target }) => target))).not.toContain(place.root);

    // Every write tool that sends content was called above; the others send none.
    const checked = new Set(calls.map(([name]) => name));
    const skipped = [...WORK_MUTATING_TOOL_NAMES].filter(
      (name) => !writeToolRequirements(name, "kernel", "required")?.includes("work.outbound"),
    );
    expect(skipped.sort()).toEqual(["gws_task_draft_complete", "m365_todo_draft_complete"]);
    expect([...WORK_MUTATING_TOOL_NAMES].filter((name) => !checked.has(name) && !skipped.includes(name))).toEqual([
      // The m365 CLI has no command for these two.
      "m365_mail_draft_reply",
      "m365_calendar_draft_update",
      "m365_file_draft_upload",
    ]);
    await h.agent.dispose();
  });

  test("an_html_body_is_shown_as_text_and_raw", async () => {
    const check = inspector();
    const html = '<title>T</title><!-- 4111 1111 --><p>Hi</p><a href="https://x.example/?q=hidden">l</a>';
    const h = await harness(place, {
      ui: true,
      calls: mailCall({ ...MAIL, bodyContents: html, bodyContentType: "HTML" }),
      services: services("kernel", check.service).all,
    });
    await h.run();
    expect(check.seen[0]).toMatchObject({ text: "Hi\nl", html });
    await h.agent.dispose();

    const plain = await harness(place, {
      ui: true,
      calls: mailCall({ ...MAIL, bodyContentType: "Text" }),
      services: services("kernel", check.service).all,
    });
    await plain.run();
    expect(check.seen[1]).not.toHaveProperty("html");
    await plain.agent.dispose();
  });

  test("outbound_sees_attachment_bytes_that_are_sent", async () => {
    const check = inspector();
    const { send, sent } = gwsUpload({ outbound: check.service });
    await send({ name: "Q4 report", sandboxPath: "q4.txt" });
    expect(sent).toHaveLength(1);
    const [attachment] = check.seen[0]?.attachments ?? [];
    expect(Buffer.from(attachment?.bytes ?? []).toString()).toBe(sent[0] ?? "nothing was sent");
    expect(attachment).toMatchObject({ name: "q4.txt", contentHash: expect.stringMatching(/^[0-9a-f]{64}$/) });
  });

  test("a_file_changed_after_the_check_is_not_sent", async () => {
    const file = join(place.root, "q4.txt");
    const drafts = createMemoryWorkDraftStore();
    const check = inspector(() => {
      writeFileSync(file, "other bytes");
      return { action: "allow" };
    });
    const { send, sent } = gwsUpload({ outbound: check.service, drafts });
    // A stored draft without a hash: the checked bytes still bind the send.
    const draft = drafts.createDraft({
      provider: "google-workspace",
      op: "file.add",
      identity: IDENTITY,
      payload: { name: "q4.txt", filePath: file },
    });
    await expect(send({ draftId: draft.draftId, revision: 1 })).rejects.toMatchObject({ code: "ERR_PRISM_WORK_DRAFT_DIGEST" });
    expect(check.seen).toHaveLength(1);
    expect(sent).toEqual([]);
  });

  test("a_file_changed_after_approval_never_reaches_the_check", async () => {
    const file = join(place.root, "q4.txt");
    const drafts = createMemoryWorkDraftStore();
    const check = inspector();
    const { send, sent } = gwsUpload({ outbound: check.service, drafts });
    const draft = drafts.createDraft({
      provider: "google-workspace",
      op: "file.add",
      identity: IDENTITY,
      payload: { name: "q4.txt", filePath: file, contentHash: "0".repeat(64) },
    });
    await expect(send({ draftId: draft.draftId, revision: 1 })).rejects.toMatchObject({ code: "ERR_PRISM_WORK_DRAFT_DIGEST" });
    expect(check.seen).toEqual([]);
    expect(sent).toEqual([]);
  });

  for (const approval of ["service", "kernel"] as const) {
    test(`required_outbound_without_service_registers_no_sending_tools (${approval})`, async () => {
      const { m365_todo, google } = gatedOps();
      const connectorConfig = { ...opened(place, m365_todo, google), outbound: "required" } as const;
      const without = await harness(place, { approval, services: services(approval).all, connectorConfig });
      const writes = without.agent.tools.map((tool) => tool.name).filter((name) => WORK_MUTATING_TOOL_NAMES.has(name));
      expect(writes.sort()).toEqual(["gws_task_draft_complete", "m365_todo_draft_complete"]);
      const notes = without.agent.inspect().statusNotes.map((note) => note.message);
      expect(notes.join("\n")).toContain("need the host services work.outbound;");
      await without.agent.dispose();

      const given = await harness(place, { approval, services: services(approval, inspector().service).all, connectorConfig });
      expect(given.agent.tools.map((tool) => tool.name)).toContain(SEND);
      await given.agent.dispose();
    });
  }
});

describe("the inbound file scan", () => {
  test("scan_inbound_receives_bytes_and_can_refuse_them", async () => {
    const seen: unknown[] = [];
    const adapter = { ...gwsAdapter([]), allowedOps: new Set(["file.get"] as const), runOp: async () => new TextEncoder().encode("virus") };
    const [get] = createWorkTools({
      googleWorkspace: adapter,
      filesystem: createLocalWorkFilesystem(place.root),
      scanInbound: ({ bytes, name }) => {
        seen.push(new TextDecoder().decode(bytes), name);
        throw new Error("refused by the scan");
      },
    });
    const context = { sessionId: "s", runId: "r", toolCallId: "t" };
    await expect(Promise.resolve(get?.execute({ id: "f1", destPath: "in.txt" }, context))).rejects.toThrow("refused by the scan");
    expect(seen).toEqual(["virus", "f1"]);
    expect(() => readFileSync(join(place.root, "in.txt"))).toThrow();
  });

  test("no_download_tool_without_a_scan", () => {
    const adapter = { ...gwsAdapter([]), allowedOps: new Set(["file.get"] as const) };
    expect(createWorkTools({ googleWorkspace: adapter })).toEqual([]);
  });
});

/** The operations an adapter leaves out unless the host allows them. */
function gatedOps() {
  return {
    m365_todo: [
      "version",
      "mail.send",
      "calendar.add",
      "calendar.delete",
      "file.add",
      "file.copy",
      "file.share",
      "todo.add",
      "todo.complete",
    ],
    google: [
      ...["version", "mail.send", "mail.reply", "calendar.add", "calendar.update", "calendar.delete"],
      ...["file.add", "file.share", "task.add", "task.complete"],
      ...["docs.create", "docs.update", "sheets.create", "sheets.update", "slides.create", "slides.update"],
    ],
  };
}

function opened(at: Workplace, m365Ops: readonly string[], gwsOps: readonly string[]) {
  const { verified: _verified, ...identity } = IDENTITY;
  const common = { credential: "env:PRISM_TEST_WORK_WRITE_TOKEN", configDir: at.root, identity: identity as unknown as JsonObject };
  return {
    microsoft365: { ...common, binary: join(at.root, "m365"), allowedOps: m365Ops },
    google: { ...common, binary: join(at.root, "gws"), allowedOps: gwsOps },
  };
}

/** A `gws` CLI adapter whose runner keeps the bytes of each file it is given. */
function gwsAdapter(sent: string[], drafts?: ReturnType<typeof createMemoryWorkDraftStore>) {
  const runner = {
    async exec(argv: readonly string[]) {
      const at = argv.indexOf("--upload");
      if (at !== -1) sent.push(readFileSync(argv[at + 1] ?? "", "utf8"));
      return { exitCode: 0, stdout: argv[0] === "--version" ? '"9.9.9"' : '{"id":"f1"}', stderr: "" };
    },
  } as WorkCliRunner;
  return createGoogleWorkspaceCliAdapter({
    binary: "gws",
    configDir: place.root,
    identity: IDENTITY,
    allowedOps: ["version", "file.add"],
    runner,
    filesystem: createLocalWorkFilesystem(place.root),
    ...(drafts ? { draftStore: drafts } : {}),
  });
}

/** The upload tool of the library entry, approved by its host, over a `q4.txt` in the root. */
function gwsUpload(options: { outbound: WorkOutboundInspector; drafts?: ReturnType<typeof createMemoryWorkDraftStore> }) {
  writeFileSync(join(place.root, "q4.txt"), "quarterly");
  const sent: string[] = [];
  const [upload] = createWorkTools({
    googleWorkspace: gwsAdapter(sent, options.drafts),
    filesystem: createLocalWorkFilesystem(place.root),
    approval: { isApproved: () => true },
    idempotencyStore: createMemoryIdempotencyStore(),
    outbound: options.outbound,
  });
  if (!upload) throw new Error("the upload tool is missing");
  const send = async (args: JsonObject, signal?: AbortSignal) =>
    upload.execute(args, { sessionId: "s", runId: "r", toolCallId: "t", idempotencyKey: "k", ...(signal ? { signal } : {}) });
  return { send, sent };
}
