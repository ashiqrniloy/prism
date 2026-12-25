import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createMemorySessionStore, type JsonObject } from "@arnilo/prism";
import { createMutationRecorder } from "../audit.js";
import { createMemoryWorkDraftStore } from "../drafts.js";
import { createMemoryIdempotencyStore } from "../idempotency.js";
import { CORP_ONLY, harness, IDENTITY, MAIL, TOKEN_ENV, type Workplace, workplace } from "./write-fixture.js";

const SEND = "m365_mail_draft_send";
const mailCall = (args: JsonObject = MAIL) => [[["c1", SEND, args]]] as const;
const IDENTITY_RECORD = { tenantId: "corp", userId: "worker-1", principalId: "worker-1" };

let place: Workplace;
beforeEach(() => {
  place = workplace();
});
afterEach(() => place.close());

function serviceMode(approved: boolean) {
  return {
    approval: "service",
    services: {
      "work.recipients": CORP_ONLY,
      "work.idempotency": createMemoryIdempotencyStore(),
      "work.approval": { isApproved: () => approved },
    },
  } as const;
}

describe("work.mutation audit events", () => {
  test("executed_write_emits_one_mutation_event", async () => {
    const h = await harness(place, { calls: mailCall(), ui: true });
    const seen: string[] = [];
    const session = await h.agent.session({ id: "s", create: true });
    const events = session.subscribe({ acrossRuns: true });
    const reading = (async () => {
      for await (const event of events) seen.push(event.type === "package.event" ? event.name : event.type);
    })();
    await session.run("go", { principal: { kind: "user", id: "asker" } });
    await h.agent.dispose();
    await reading;

    const rows = h.rows.filter((row) => row.type === "package.event");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ tenantId: "t1", sessionId: "s" });
    expect(rows[0]?.event).toMatchObject({ package: "@arnilo/prism-tools/work", name: "work.mutation" });
    expect(h.mutations()[0]).toEqual({
      tool: SEND,
      toolCallId: "c1",
      op: "mail.send",
      provider: "microsoft365",
      identity: IDENTITY_RECORD,
      status: "executed",
      draftId: expect.stringMatching(/^call_/),
      revision: 1,
      payloadDigest: expect.stringMatching(/^sha256:/),
      recipients: ["alice@corp.example"],
      approval: { via: "kernel", toolCallId: "c1", approvedAt: expect.any(String) },
      decision: { via: "inline", outcome: "allow", principal: { kind: "user", id: "asker" } },
      resourceId: "sent-1",
    });
    // An event emitted after the run ended would never reach the ledger.
    const types = h.rows.map((row) => row.type);
    expect(types.indexOf("package.event")).toBeLessThan(types.indexOf("run.completed"));
    // The same event reaches subscribers.
    expect(seen.filter((name) => name === "work.mutation")).toHaveLength(1);
    // The result carries the record without the decision.
    const { decision: _decision, ...record } = h.mutations()[0] ?? {};
    expect(h.results()[0]?.metadata?.workMutation).toEqual(record);
  });

  test("audit_record_carries_no_body_or_subject", async () => {
    const h = await harness(place, {
      calls: [
        [
          ["c1", SEND, MAIL],
          ["c2", SEND, { ...MAIL, dryRun: true }],
        ],
      ],
      ui: true,
    });
    await h.run();
    expect(h.mutations()).toHaveLength(2);
    expect(JSON.stringify(h.mutations())).not.toContain("SECRET");
    expect(JSON.stringify(h.rows)).not.toContain(process.env[TOKEN_ENV] ?? "unset");
    await h.agent.dispose();
  });

  test("refused_and_dry_run_writes_are_recorded_with_their_status", async () => {
    const h = await harness(place, {
      ...serviceMode(false),
      calls: [
        [
          ["dry", SEND, { ...MAIL, dryRun: true }],
          ["waiting", SEND, MAIL],
          ["policy", SEND, { ...MAIL, to: "eve@evil.example" }],
          ["read", "m365_mail_list", {}],
        ],
      ],
    });
    await h.run();
    const byCall = Object.fromEntries(h.mutations().map((record) => [String(record.toolCallId), record]));
    expect(Object.keys(byCall).sort()).toEqual(["dry", "policy", "waiting"]);
    expect(byCall.dry).toMatchObject({ status: "dry_run", payloadDigest: byCall.waiting?.payloadDigest });
    expect(byCall.dry).not.toHaveProperty("draftId");
    expect(byCall.waiting).toMatchObject({ status: "pending_approval", revision: 1 });
    expect(byCall.waiting).not.toHaveProperty("approval");
    expect(byCall.policy).toMatchObject({ status: "refused", failureCode: "ERR_PRISM_WORK_POLICY" });
    await h.agent.dispose();
  });

  for (const approval of ["service", "kernel"] as const) {
    test(`a_write_the_policy_refused_says_who_it_was_for (${approval})`, async () => {
      const drafts = createMemoryWorkDraftStore();
      drafts.createDraft({ draftId: "d1", provider: "microsoft365", op: "mail.send", identity: IDENTITY, payload: MAIL });
      const services = {
        ...(approval === "service" ? serviceMode(true).services : { "work.recipients": CORP_ONLY }),
        "work.drafts": drafts,
      };
      const share = { fileId: "f1", role: "reader" };
      const h = await harness(place, {
        approval,
        ui: true,
        services,
        calls: [
          [
            ["new", SEND, { ...MAIL, to: "eve@evil.example" }],
            ["resumed", SEND, { draftId: "d1", revision: 1, cc: "eve@evil.example" }],
            ["dry", SEND, { ...MAIL, to: "eve@evil.example", dryRun: true }],
            ["user", "gws_file_draft_share", { ...share, type: "user", emailAddress: "eve@evil.example" }],
            ["domain", "gws_file_draft_share", { ...share, type: "domain", domain: "evil.example" }],
          ],
        ],
      });
      await h.run();
      const byCall = Object.fromEntries(h.mutations().map((record) => [String(record.toolCallId), record]));
      const refused = { status: "refused", failureCode: "ERR_PRISM_WORK_POLICY", payloadDigest: expect.stringMatching(/^sha256:/) };
      expect(byCall.new).toMatchObject({ ...refused, recipients: ["eve@evil.example"] });
      expect(byCall.resumed).toMatchObject({
        ...refused,
        draftId: "d1",
        revision: 1,
        recipients: ["alice@corp.example", "eve@evil.example"],
      });
      expect(byCall.dry).toMatchObject({ ...refused, recipients: ["eve@evil.example"] });
      expect(byCall.user).toMatchObject({ ...refused, recipients: ["eve@evil.example"] });
      expect(byCall.domain).toMatchObject({ ...refused, recipients: ["evil.example"] });
      expect(JSON.stringify(h.mutations())).not.toContain("SECRET");
      expect(h.ui.requests).toEqual([]);
      expect(place.sends()).toEqual([]);
      await h.agent.dispose();
    });
  }

  test("service_mode_records_executed_duplicate_failed_and_unknown", async () => {
    const sent = await harness(place, { ...serviceMode(true), calls: mailCall() });
    await sent.run();
    const [executed] = sent.mutations();
    expect(executed).toMatchObject({ status: "executed", approval: { via: "service", approvedAt: expect.any(String) } });
    expect(executed).not.toHaveProperty("decision");
    const context = { sessionId: "s", runId: "r", toolCallId: "again", idempotencyKey: "again" };
    const again = await sent.tool(SEND).execute({ draftId: String(executed?.draftId) }, context);
    expect(again.metadata?.workMutation).toMatchObject({ status: "duplicate", resourceId: "sent-1" });
    await sent.agent.dispose();

    // A thrown failure has no result metadata: the event still says what is known.
    const failed = await harness(place, { ...serviceMode(true), calls: mailCall({ ...MAIL, bodyContentType: "RTF" }) });
    await failed.run();
    expect(failed.results()[0]?.error?.code).toBe("ERR_PRISM_WORK_INPUT");
    expect(failed.mutations()).toMatchObject([{ status: "failed", failureCode: "ERR_PRISM_WORK_INPUT", revision: 1 }]);
    await failed.agent.dispose();

    place.breakCli();
    const unknown = await harness(place, { ...serviceMode(true), calls: mailCall() });
    await unknown.run();
    expect(unknown.mutations()).toMatchObject([{ status: "unknown" }]);
    await unknown.agent.dispose();
  });

  test("decision_and_its_principal_are_joined_to_a_reject_in_a_new_process", async () => {
    const store = createMemorySessionStore();
    const first = await harness(place, { calls: mailCall(), store });
    await first.run();
    const [pending] = first.pending();
    await first.agent.dispose();

    const second = await harness(place, { store });
    await second.resume("reject_once", pending?.approvalId ?? "");
    expect(second.mutations()).toEqual([
      {
        tool: SEND,
        toolCallId: "c1",
        op: "mail.send",
        provider: "microsoft365",
        identity: IDENTITY_RECORD,
        status: "denied",
        failureCode: "approval_rejected",
        decision: { via: "resume", outcome: "deny", principal: { kind: "user", id: "boss" } },
      },
    ]);
    expect(place.sends()).toEqual([]);
    await second.agent.dispose();
  });

  test("a_call_that_ends_while_its_send_runs_is_unknown", () => {
    const adapter = { provider: "microsoft365", identity: { tenantId: "corp", principal: { kind: "user", id: "w" } } };
    const spec = { name: SEND, op: "mail.send" };
    const recorder = createMutationRecorder(new Map([[SEND, { spec, adapter }]]) as never);
    const event = {
      type: "tool.completed",
      sessionId: "s",
      runId: "r",
      toolCallId: "c1",
      name: SEND,
      result: { toolCallId: "c1", name: SEND, error: { code: "tool_timeout", message: "late" } },
      metadata: { durationMs: 1, status: "error" },
      status: "error",
    } as never;
    expect(recorder.settle(event)).toMatchObject({ status: "unknown", failureCode: "tool_timeout" });
  });
});
