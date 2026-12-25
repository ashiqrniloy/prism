import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import type { ToolExecutionContext } from "@arnilo/prism";
import { asRecord, optInteger, optString, reqString } from "../args.js";
import { identityKey } from "../idempotency.js";
import type { AgentIdentity } from "../identity.js";
import { buildMicrosoft365Argv, createMemoryIdempotencyStore, createMicrosoft365CliAdapter, createWorkTools } from "../index.js";
import { mergeDraftArgs } from "../tool-helpers.js";
import type { WorkDraft } from "../types.js";

const identity: AgentIdentity = {
  tenantId: "tenant-1",
  userId: "user-1",
  principal: { kind: "user", id: "user-1" },
  scopes: ["Mail.Send"],
  issuedAt: new Date().toISOString(),
  verified: true,
};

const ctx: ToolExecutionContext = { sessionId: "s1", runId: "r1", toolCallId: "tc-1", idempotencyKey: "prism:tool-effect:v1:args" };

function sendTool(sent: string[][]) {
  const adapter = createMicrosoft365CliAdapter({
    binary: "/usr/bin/m365",
    identity,
    configDir: "/tmp/prism-m365-args-test",
    runner: {
      async exec(argv: readonly string[]) {
        if (argv[0] === "version") return { exitCode: 0, stdout: '"v11.7.0"', stderr: "" };
        sent.push([...argv]);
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

describe("connector arguments", () => {
  it("optional_empty_string_is_absent_everywhere", async () => {
    assert.equal(optString({ cc: "" }, "cc"), undefined);
    assert.equal(optString({}, "cc"), undefined);
    assert.equal(optString({ cc: "a@contoso.com" }, "cc"), "a@contoso.com");
    assert.throws(() => optString({ cc: 3 }, "cc"), { code: "ERR_PRISM_WORK_INPUT" });
    assert.equal(optInteger({ maxResults: "" }, "maxResults", 10), undefined);
    assert.equal(optInteger({ maxResults: "7" }, "maxResults", 10), 7);
    assert.throws(() => optInteger({ maxResults: "11" }, "maxResults", 10), /from 1 to 10/);
    // The adapter treats "" as absent too (it used to refuse it after the tool accepted it).
    assert.deepEqual(buildMicrosoft365Argv("mail.list", { folderName: "", userId: "" }).slice(-1), ["--folderName=inbox"]);

    const sent: string[][] = [];
    const result = await sendTool(sent).execute(
      { to: "a@contoso.com", subject: "Hi", bodyContents: "Body", cc: "", bcc: "", bodyContentType: "", idempotencyKey: "empty-1" },
      ctx,
    );
    assert.equal((result.value as { status: string }).status, "executed");
    const argv = sent.find((call) => call[1] === "mail" && call[2] === "send")!;
    assert.ok(!argv.includes(""), "no adapter argument is the empty string");
    assert.ok(!argv.some((token) => /^--(cc|bcc|bodyContentType)(=|$)/.test(token)));
  });

  it("required_empty_string_is_refused", async () => {
    assert.throws(() => reqString({ id: "" }, "id"), { code: "ERR_PRISM_WORK_INPUT", message: "id must be a non-empty string" });
    assert.throws(() => reqString({}, "id"), { code: "ERR_PRISM_WORK_INPUT" });
    const sent: string[][] = [];
    await assert.rejects(async () => sendTool(sent).execute({ to: "", subject: "Hi", bodyContents: "Body" }, ctx), {
      code: "ERR_PRISM_WORK_INPUT",
      message: "to must be a non-empty string",
    });
    assert.equal(sent.length, 0);
  });

  it("merge_draft_args_keeps_existing_fields", async () => {
    const draft = {
      draftId: "d1",
      identityKey: identityKey(identity),
      payload: { to: "a@contoso.com", subject: "Old", bodyContents: "Body", cc: "c@contoso.com" },
    } as unknown as WorkDraft;
    const adapter = { identity, getDraft: async (id: string) => (id === "d1" ? draft : undefined) };
    const spec = { fields: ["to", "subject", "bodyContents", "cc", "bcc"], required: ["to", "subject", "bodyContents"] };
    assert.deepEqual(await mergeDraftArgs({ draftId: "d1", revision: 2, subject: "New", cc: "" }, adapter, spec), {
      to: "a@contoso.com",
      subject: "New",
      bodyContents: "Body",
      cc: "c@contoso.com",
      draftId: "d1",
      revision: 2,
    });
    await assert.rejects(() => mergeDraftArgs({ draftId: "missing", subject: "x" }, adapter, spec), /to must be a non-empty string/);
    assert.deepEqual(asRecord([1]), undefined);
  });
});
