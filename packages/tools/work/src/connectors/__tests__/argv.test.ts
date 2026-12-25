import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import type { JsonObject, ToolExecutionContext } from "@arnilo/prism";
import type { AgentIdentity } from "../identity.js";
import {
  buildGoogleWorkspaceArgv,
  buildMicrosoft365Argv,
  createMemoryIdempotencyStore,
  createMicrosoft365CliAdapter,
  createWorkTools,
} from "../index.js";
import type { GoogleWorkspaceOp, Microsoft365Op } from "../types.js";

// Plan 265 Task 9 (tools-work TW-S4): a model value never becomes a CLI option.

const identity: AgentIdentity = {
  tenantId: "tenant-1",
  userId: "user-1",
  principal: { kind: "user", id: "user-1" },
  scopes: ["Mail.Send"],
  issuedAt: new Date().toISOString(),
  verified: true,
};

const ctx: ToolExecutionContext = { sessionId: "s1", runId: "r1", toolCallId: "tc-1", idempotencyKey: "prism:tool-effect:v1:argv" };

/** Every spawn the runner sees, `version` included. */
function sendTool(spawned: string[][]) {
  const adapter = createMicrosoft365CliAdapter({
    binary: "/usr/bin/m365",
    identity,
    configDir: "/tmp/prism-m365-argv-test",
    runner: {
      async exec(argv: readonly string[]) {
        spawned.push([...argv]);
        if (argv[0] === "version") return { exitCode: 0, stdout: '"v11.7.0"', stderr: "" };
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    },
  });
  return createWorkTools({
    microsoft365: adapter,
    idempotencyStore: createMemoryIdempotencyStore(),
    approval: { isApproved: () => true },
    externalRecipients: { allow: () => true },
  }).find((tool) => tool.name === "m365_mail_draft_send")!;
}

/** Free-text model arguments per op; enumerated arguments carry a valid value and are left out of the check. */
const M365_CASES: Record<
  Exclude<Microsoft365Op, "version" | "file.get" | "mail.attachment.get" | "mail.reply" | "calendar.update">,
  { free: string[]; fixed?: JsonObject }
> = {
  "mail.list": { free: ["folderId", "userName"] },
  "mail.get": { free: ["id", "userId"] },
  "mail.send": { free: ["to", "subject", "bodyContents", "cc", "bcc"], fixed: { bodyContentType: "HTML" } },
  "calendar.list": { free: ["calendarId", "userName", "startDateTime", "endDateTime"] },
  "calendar.add": { free: ["subject", "calendarName"], fixed: { start: "2026-10-01T07:00:00Z", end: "2026-10-01T08:00:00Z" } },
  "calendar.delete": { free: ["eventId"] },
  "mail.search": { free: ["query"] },
  "file.search": { free: ["query"] },
  "file.list": { free: ["webUrl", "folderUrl"] },
  "file.add": { free: ["folderUrl", "filePath", "siteUrl"] },
  "file.copy": { free: ["webUrl", "sourceUrl", "targetUrl"] },
  "file.share": { free: ["webUrl", "fileId"], fixed: { type: "edit" } },
  "todo.list": { free: ["listId"] },
  "todo.add": { free: ["title", "listName"] },
  "todo.complete": { free: ["id", "listId"] },
  "planner.list": { free: ["planId"] },
  "planner.add": { free: ["title", "planId", "bucketId"] },
  "planner.complete": { free: ["id"] },
};

/** Arguments the CLI names differently. */
const M365_OPTION_NAMES: Readonly<Record<string, string>> = { eventId: "id", query: "queryText" };

const GWS_CASES: Partial<Record<GoogleWorkspaceOp, { free: string[]; fixed?: JsonObject }>> = {
  "mail.list": { free: ["q", "userId"] },
  "mail.get": { free: ["id", "userId"] },
  "mail.send": { free: ["to", "subject", "body", "cc", "bcc", "from"] },
  "calendar.list": { free: ["calendarId", "timeMin", "timeMax"] },
  "mail.search": { free: ["query"] },
  "mail.attachment.get": { free: ["messageId"] },
  "mail.reply": { free: ["to", "subject", "body", "threadId"] },
  "calendar.add": { free: ["summary", "calendarId"], fixed: { start: "2026-10-01T07:00:00Z", end: "2026-10-01T08:00:00Z" } },
  "calendar.update": { free: ["eventId", "summary", "calendarId"], fixed: { start: "2026-10-01T07:00:00Z", end: "2026-10-01T08:00:00Z" } },
  "calendar.delete": { free: ["eventId", "calendarId"] },
  "file.list": { free: ["q"] },
  "file.add": { free: ["name", "parentId", "filePath"] },
  "file.share": { free: ["fileId", "emailAddress"], fixed: { type: "user", role: "writer" } },
  "task.list": { free: ["tasklist"] },
  "task.add": { free: ["title", "tasklist"] },
  "task.complete": { free: ["id", "tasklist"] },
  "docs.create": { free: ["title"] },
  "sheets.create": { free: ["title"] },
  "slides.create": { free: ["title"] },
};

function dashArgs(free: readonly string[], fixed: JsonObject = {}): JsonObject {
  // An id with a path character is refused, so an id's dangerous value names a file without one.
  const value = (key: string) => (/(^i|I)d$/.test(key) ? `--evil-${key}=id_rsa` : `--evil-${key}=/home/agent/.ssh/id_rsa`);
  return { ...Object.fromEntries(free.map((key) => [key, value(key)])), ...fixed };
}

describe("CLI argv carries model values as values", () => {
  it("enum_value_starting_with_dash_is_refused", async () => {
    const spawned: string[][] = [];
    await assert.rejects(
      async () =>
        sendTool(spawned).execute(
          { to: "a@example.com", subject: "s", bodyContents: "b", bodyContentType: "--attachment=/home/agent/.ssh/id_rsa" },
          ctx,
        ),
      { code: "ERR_PRISM_WORK_INPUT", message: /^bodyContentType must be Text or HTML; the draft was not sent$/ },
    );
    assert.deepEqual(spawned, [], "no process starts, not even version");
    assert.throws(() => buildMicrosoft365Argv("mail.send", { to: "a", subject: "s", bodyContents: "b", bodyContentType: "text" }), {
      code: "ERR_PRISM_WORK_INPUT",
    });
    assert.throws(() => buildMicrosoft365Argv("file.share", { webUrl: "w", fileId: "f", type: "--scope=anonymous" }), {
      code: "ERR_PRISM_WORK_INPUT",
      message: "type must be view or edit",
    });
  });

  it("body_starting_with_dash_is_sent", async () => {
    const spawned: string[][] = [];
    const result = await sendTool(spawned).execute(
      { to: "a@example.com", subject: "s", bodyContents: "- item one", bodyContentType: "Text", idempotencyKey: "dash-body" },
      ctx,
    );
    assert.equal((result.value as { status: string }).status, "executed");
    assert.deepEqual(
      spawned.find((argv) => argv[1] === "mail"),
      [
        "outlook",
        "mail",
        "send",
        "--output",
        "json",
        "--to=a@example.com",
        "--subject=s",
        "--bodyContents=- item one",
        "--bodyContentType=Text",
      ],
    );
  });

  it("a value the m365 CLI would replace by a file or the user's name starts no process", async () => {
    const mail = { to: "a@example.com", subject: "s", bodyContents: "b" };
    for (const [field, value] of [
      ["bodyContents", "@/home/agent/.ssh/id_rsa"],
      ["subject", "@notes.txt"],
      ["bodyContents", " @meUserName "],
      ["subject", "\t@meid"],
    ] as const) {
      const spawned: string[][] = [];
      await assert.rejects(async () => sendTool(spawned).execute({ ...mail, [field]: value }, ctx), {
        code: "ERR_PRISM_WORK_INPUT",
        message: new RegExp(`^${field} must not start with "@"`),
      });
      assert.deepEqual(spawned, []);
    }
    for (const [op, { free, fixed }] of Object.entries(M365_CASES)) {
      for (const key of free) {
        const args = { ...dashArgs(free, fixed), [key]: "@secret" };
        assert.throws(() => buildMicrosoft365Argv(op as Microsoft365Op, args), { code: "ERR_PRISM_WORK_INPUT" }, `${op}: ${key}`);
      }
    }
  });

  it("a quoted value keeps its quotes, and a quoted file reference stays text", () => {
    // The CLI's option parser removes one pair of quotes around a whole value before it looks for "@".
    const seen = (value: string) =>
      buildMicrosoft365Argv("mail.send", { to: "a@example.com", subject: "s", bodyContents: value })
        .find((token) => token.startsWith("--bodyContents="))
        ?.slice("--bodyContents=".length)
        .replace(/^(["'])([\s\S]*)\1$/, "$2");
    for (const value of ['"Yes."', "'Yes.'", '"@/home/agent/.ssh/id_rsa"', '""', '"', '"a" and "b"', 'He said "yes"', "plain"]) {
      assert.equal(seen(value), value);
    }
  });

  it("model_values_are_single_name_value_tokens", () => {
    // m365: every model value is one `--name=value` token, even when it looks like an option.
    for (const [op, { free, fixed }] of Object.entries(M365_CASES)) {
      const args = dashArgs(free, fixed);
      const argv = buildMicrosoft365Argv(op as Microsoft365Op, args);
      for (const key of free) {
        const value = args[key] as string;
        assert.ok(!argv.includes(value), `${op}: ${key} is not its own token`);
        const name = M365_OPTION_NAMES[key] ?? key;
        assert.ok(argv.includes(`--${name}=${value}`), `${op}: ${key} is sent as --${name}=value`);
      }
      for (const token of argv) assert.ok(!token.startsWith("--evil-"), `${op}: no model value is an option`);
    }
    // gws: a value outside JSON that starts with "-" is refused; inside --params/--json it is data.
    for (const [op, { free, fixed }] of Object.entries(GWS_CASES)) {
      const args = dashArgs(free, fixed);
      let argv: string[];
      try {
        argv = buildGoogleWorkspaceArgv(op as GoogleWorkspaceOp, args);
      } catch (error) {
        assert.equal((error as { code?: string }).code, "ERR_PRISM_WORK_INPUT", `${op}: refused as input`);
        assert.ok(op === "mail.send" || op === "file.add", `${op}: only option-token ops refuse`);
        continue;
      }
      for (const token of argv) assert.ok(!token.startsWith("--evil-"), `${op}: no model value is a token of its own`);
    }
    const ok = buildGoogleWorkspaceArgv("mail.send", { to: "a@example.com", subject: "Hi", body: "Body" });
    assert.deepEqual(ok, ["gmail", "+send", "--to", "a@example.com", "--subject", "Hi", "--body", "Body"]);
    assert.throws(() => buildGoogleWorkspaceArgv("mail.send", { to: "a@example.com", subject: "-x", body: "Body" }), {
      code: "ERR_PRISM_WORK_INPUT",
      message: 'subject must not start with "-"',
    });
  });
});
