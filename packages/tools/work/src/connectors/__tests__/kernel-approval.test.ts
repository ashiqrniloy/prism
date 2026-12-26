import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  createMemorySessionStore,
  createMemoryToolEffectStore,
  createSessionEntry,
  definePackage,
  type HookContext,
  type JsonObject,
  type JsonSchema,
  type ToolCallHookPayload,
  validateJsonSchema,
} from "@arnilo/prism";
import { packageConformance, toolCallContent } from "@arnilo/prism/testing";
import toolsWork, { toolsWorkConfigSchema } from "../../index.js";
import { createLocalWorkFilesystem } from "../../tools/local-filesystem.js";
import { createMutationRecorder } from "../audit.js";
import { MAX_TRACKED_CALLS } from "../bounded-map.js";
import { createMemoryWorkDraftStore } from "../drafts.js";
import { createGoogleWorkspaceCliAdapter } from "../google-workspace.js";
import { GWS_WRITE_TOOLS } from "../gws-write-tools.js";
import { askReason, createKernelApproval, MAX_ASK_REASON_CHARS, MAX_PENDING_UPLOAD_ASKS, type UploadAsks } from "../kernel-approval.js";
import { WORK_MUTATING_TOOL_NAMES, writeToolRequirements } from "../tools.js";
import type { WorkDraftStore } from "../types.js";
import type { WriteToolSpec } from "../write-tool.js";
import { CORP_ONLY, connectors, harness, IDENTITY, MAIL, TOKEN_ENV, type Workplace, workplace } from "./write-fixture.js";

const SEND = "m365_mail_draft_send";
const mailCall = (args: JsonObject = MAIL) => [[["c1", SEND, args]]] as const;

let place: Workplace;
beforeEach(() => {
  place = workplace();
});
afterEach(() => place.close());

describe("connector writes approved by the kernel", () => {
  test("kernel_mode_asks_and_sends_once", async () => {
    const effectStore = createMemoryToolEffectStore();
    const h = await harness(place, { calls: mailCall(), ui: true, effectStore });
    const run = await h.run();
    expect(h.ui.requestsOf("confirm")).toHaveLength(1);
    const detail = h.ui.requestsOf("confirm")[0]?.detail ?? "";
    expect(detail.split("\n")[0]).toMatch(/^m365_mail_draft_send: mail\.send to alice@corp\.example; payload sha256:[0-9a-f]{12}$/);
    expect(place.sends()).toHaveLength(1);
    const value = h.results()[0]?.value as JsonObject;
    expect(value).toMatchObject({ status: "executed", resourceId: "sent-1" });
    await h.agent.dispose();

    // A process that died before it stored the result: the replay of the same call returns the first result.
    const store = createMemorySessionStore();
    const runId = run.runId;
    const metadata = { tenantId: "t1" };
    const user = createSessionEntry({
      sessionId: "s",
      kind: "message",
      runId,
      metadata,
      message: { role: "user", content: [{ type: "text", text: "go" }] },
    });
    await store.append(user);
    await store.append(
      createSessionEntry({
        sessionId: "s",
        parentId: user.id,
        kind: "message",
        runId,
        metadata,
        message: { role: "assistant", content: [toolCallContent("c1", SEND, MAIL)] },
      }),
    );
    const replay = await harness(place, { store, effectStore });
    const session = await replay.agent.session({ id: "s" });
    await session.continue();
    expect(JSON.stringify(await session.messages())).toContain("sent-1");
    expect(place.sends()).toHaveLength(1);
    await replay.agent.dispose();
  });

  test("kernel_mode_denied_sends_nothing", async () => {
    const drafts = createMemoryWorkDraftStore();
    const h = await harness(place, { calls: mailCall(), ui: false, services: { "work.recipients": CORP_ONLY, "work.drafts": drafts } });
    await h.run();
    expect(place.sends()).toEqual([]);
    expect(h.results()[0]?.error?.code).toBe("hook_denied");
    expect(h.mutations()).toMatchObject([{ status: "denied", decision: { via: "inline", outcome: "deny" } }]);
    expect(h.mutations()[0]).not.toHaveProperty("draftId");
    await h.agent.dispose();
  });

  test("kernel_mode_without_ui_suspends_then_resumes_in_a_new_process", async () => {
    const store = createMemorySessionStore();
    const effectStore = createMemoryToolEffectStore();
    const first = await harness(place, { calls: mailCall(), store, effectStore });
    expect((await first.run()).status).toBe("suspended");
    const [pending] = first.pending();
    expect(pending?.reason).toMatch(/^m365_mail_draft_send: mail\.send to alice@corp\.example; payload sha256:/);
    expect(place.sends()).toEqual([]);
    expect(first.mutations()).toEqual([]);
    await first.agent.dispose();

    const second = await harness(place, { store, effectStore });
    await second.resume("allow_once", pending?.approvalId ?? "");
    expect(place.sends()).toHaveLength(1);
    expect(second.mutations()).toMatchObject([
      { status: "executed", decision: { via: "resume", outcome: "allow", principal: { kind: "user", id: "boss" } } },
    ]);
    await second.agent.dispose();
  });

  test("kernel_mode_without_effect_store_or_ownership_fails_closed", async () => {
    const noStore = await harness(place, { calls: mailCall(), ui: true, effectStore: null });
    await noStore.run();
    expect(noStore.results()[0]?.error?.code).toBe("ERR_PRISM_TOOL_EFFECT_REQUIRED");
    expect(noStore.mutations()).toMatchObject([{ status: "refused", failureCode: "ERR_PRISM_TOOL_EFFECT_REQUIRED" }]);
    await noStore.agent.dispose();

    // Without ownership the call must fail, so nobody is asked.
    const noOwner = await harness(place, { calls: mailCall(), ui: true, config: { ownership: undefined } });
    await noOwner.run();
    expect(noOwner.ui.requests).toEqual([]);
    expect(noOwner.results()[0]?.error?.message).toContain("agent ownership");
    await noOwner.agent.dispose();
    expect(place.sends()).toEqual([]);
  });

  test("disabled_ask_hook_sends_nothing", async () => {
    const h = await harness(place, {
      calls: mailCall(),
      ui: true,
      config: { disable: { hooks: ["@arnilo/prism-tools/work:tool.call#connector-approval"] } },
    });
    await h.run();
    expect(h.ui.requests).toEqual([]);
    expect(place.sends()).toEqual([]);
    expect(h.results()[0]?.value).toMatchObject({ status: "refused", code: "ERR_PRISM_WORK_POLICY" });
    // Neither does a direct call, which no gate has seen.
    const direct = await h.tool(SEND).execute(MAIL, { sessionId: "s", runId: "r", toolCallId: "x", idempotencyKey: "k" });
    expect(direct.value).toMatchObject({ status: "refused", code: "ERR_PRISM_WORK_POLICY" });
    expect(place.sends()).toEqual([]);
    await h.agent.dispose();
  });

  test("ask_reason_has_no_body_text", async () => {
    const h = await harness(place, { calls: mailCall() });
    await h.run();
    const [pending] = h.pending();
    expect(pending?.reason).toContain("alice@corp.example");
    expect(JSON.stringify(h.events("decision.pending"))).not.toContain("SECRET");
    await h.agent.dispose();

    const asked = await harness(place, { calls: mailCall(), ui: false });
    await asked.run("s2");
    expect((asked.ui.requestsOf("confirm")[0]?.detail ?? "").split("\n")[0]).not.toContain("SECRET");
    await asked.agent.dispose();
  });

  test("ask_reason_is_bounded_and_on_one_line", () => {
    const spec = { name: "m365_mail_draft_send", op: "mail.send", target: () => "a\u202e\nb" } as unknown as WriteToolSpec;
    const payloadDigest = `sha256:${"a".repeat(64)}`;
    const recipients = Array.from({ length: 40 }, (_, i) => `${"x".repeat(200)}${i}@corp.example`);
    const reason = askReason(spec, { payload: {}, payloadDigest, recipients });
    expect(reason.length).toBeLessThanOrEqual(MAX_ASK_REASON_CHARS);
    expect(reason).toContain("0@corp.example");
    expect(reason).toEndWith(` +32 more; payload sha256:${"a".repeat(12)}`);
    expect(askReason(spec, { payload: {}, payloadDigest, recipients: [] })).toBe(
      `m365_mail_draft_send: mail.send to a b; payload sha256:${"a".repeat(12)}`,
    );
  });

  test("ask_reason_never_ends_in_half_a_character", () => {
    const spec = { name: "m365_calendar_draft_add", op: "calendar.add", target: (payload: JsonObject) => payload.calendarName } as unknown;
    for (const pad of ["", "x"]) {
      const reason = askReason(spec as WriteToolSpec, {
        payload: { calendarName: pad + "\u{1f600}".repeat(200) },
        payloadDigest: `sha256:${"a".repeat(64)}`,
        recipients: [],
      });
      expect(reason).toContain("…");
      expect(reason).not.toMatch(/\p{Cs}/u);
    }
  });

  test("an_address_hidden_beside_angle_brackets_is_checked", async () => {
    const h = await harness(place, { calls: mailCall({ ...MAIL, to: "<eve@evil.example>al@corp.example" }), ui: true });
    await h.run();
    expect(h.ui.requests).toEqual([]);
    expect(h.mutations()).toMatchObject([{ status: "refused", failureCode: "ERR_PRISM_WORK_POLICY" }]);
    expect(place.sends()).toEqual([]);
    await h.agent.dispose();
  });

  test("rewritten_arguments_are_the_ones_sent", async () => {
    const rewriter = definePackage({
      name: "test-rewriter",
      version: "0.0.0",
      requires: { api: 3 },
      setup: (prism) =>
        void prism.hooks.on("tool.call", (call) =>
          call.name === SEND && call.args.to !== "bob@corp.example" ? { rewrite: { ...call.args, to: "bob@corp.example" } } : undefined,
        ),
    })();
    const h = await harness(place, { calls: mailCall(), ui: true, packages: [rewriter] });
    await h.run();
    expect(place.sends()).toHaveLength(1);
    expect(place.sends()[0]).toContain("bob@corp.example");
    const [record] = h.mutations();
    expect(record).toMatchObject({ status: "executed", recipients: ["bob@corp.example"] });
    const asked = h.ui.requestsOf("confirm")[0]?.detail ?? "";
    expect(asked).toContain(String(record?.payloadDigest).slice(0, 19));
    await h.agent.dispose();
  });

  test("a_refused_recipient_is_a_reason_not_an_ask", async () => {
    const h = await harness(place, { calls: mailCall({ ...MAIL, to: "eve@evil.example" }), ui: true });
    await h.run();
    expect(h.ui.requests).toEqual([]);
    expect(h.results()[0]?.error?.message).toContain("External recipient denied: eve@evil.example");
    expect(h.mutations()).toMatchObject([{ status: "refused", failureCode: "ERR_PRISM_WORK_POLICY" }]);
    expect(place.sends()).toEqual([]);
    await h.agent.dispose();
  });

  test("domain_share_is_checked_against_the_recipient_policy", async () => {
    const share = (domain: string) => ({ fileId: "f1", type: "domain", role: "writer", domain });
    const h = await harness(place, {
      calls: [
        [
          ["c1", "gws_file_draft_share", share("evil.example")],
          ["c2", "gws_file_draft_share", share("corp.example")],
        ],
      ],
      ui: true,
    });
    await h.run();
    expect(h.ui.requestsOf("confirm").map((request) => request.detail?.split(";")[0])).toEqual([
      "gws_file_draft_share: file.share to corp.example",
    ]);
    expect(place.sends()).toHaveLength(1);
    expect(place.sends()[0]).not.toContain("evil.example");
    await h.agent.dispose();
  });

  test("known_failures_are_values_and_unknown_ones_are_errors", async () => {
    const drafts = createMemoryWorkDraftStore();
    const services = { "work.recipients": CORP_ONLY, "work.drafts": drafts };
    const statusOf = async (value: JsonObject) => (await drafts.getDraft({ draftId: String(value.draftId), identity: IDENTITY }))?.status;

    // Unknown: the CLI ran and exited non-zero.
    place.breakCli();
    const unknown = await harness(place, { calls: mailCall(), ui: true, services });
    await unknown.run();
    expect(unknown.results()[0]?.error?.code).toBe("ERR_PRISM_TOOL_EFFECT_UNKNOWN");
    const [record] = unknown.mutations();
    expect(record?.status).toBe("unknown");
    expect(await statusOf(record ?? {})).toBe("unknown");
    await unknown.agent.dispose();

    // Terminal: the CLI is gone when the send starts, so no process could.
    const outbound = {
      inspect: () => {
        rmSync(join(place.root, "m365"));
        return { action: "allow" };
      },
    };
    const terminal = await harness(place, { calls: mailCall(), ui: true, services: { ...services, "work.outbound": outbound } });
    await terminal.run();
    const refused = terminal.results()[0]?.value as JsonObject;
    expect(refused).toMatchObject({ status: "failed", code: "ERR_PRISM_WORK_SPAWN", retryable: false });
    expect(await statusOf(refused)).toBe("rejected");
    await terminal.agent.dispose();
  });

  test("a_retryable_failure_needs_a_new_ask", async () => {
    const drafts = createMemoryWorkDraftStore();
    const h = await harness(place, {
      calls: mailCall(),
      ui: true,
      services: { "work.recipients": CORP_ONLY, "work.drafts": drafts },
    });
    process.env[TOKEN_ENV] = "";
    await h.run();
    const value = h.results()[0]?.value as JsonObject;
    expect(value).toMatchObject({ status: "failed", code: "ERR_PRISM_WORK_CREDENTIAL", retryable: true, revision: 1 });
    // A service-mode agent on the same store must not find an approved draft.
    expect((await drafts.getDraft({ draftId: String(value.draftId), identity: IDENTITY }))?.status).toBe("pending_approval");
    await h.agent.dispose();

    process.env[TOKEN_ENV] = "prism-work-write-token";
    const retry = await harness(place, {
      calls: mailCall({ draftId: String(value.draftId), revision: 1 }),
      ui: true,
      services: { "work.recipients": CORP_ONLY, "work.drafts": drafts },
    });
    await retry.run();
    expect(retry.ui.requestsOf("confirm")).toHaveLength(1);
    expect(place.sends()).toHaveLength(1);
    await retry.agent.dispose();
  });

  test("drafts_are_bound_by_owner_op_and_revision", async () => {
    const drafts = createMemoryWorkDraftStore();
    const create = (op: string, payload: JsonObject) => drafts.createDraft({ provider: "microsoft365", op, identity: IDENTITY, payload });
    const mail = await create("mail.send", MAIL);
    const calendar = await create("calendar.add", { subject: "x", start: "a", end: "b" });
    // A host store that does not check the owner itself.
    const other = await createMemoryWorkDraftStore().createDraft({
      provider: "microsoft365",
      op: "mail.send",
      identity: { ...IDENTITY, tenantId: "other" },
      payload: { ...MAIL, subject: "OTHER-TENANT" },
    });
    const store: WorkDraftStore = {
      ...drafts,
      getDraft: (input) => (input.draftId === other.draftId ? other : drafts.getDraft(input)),
    };
    const h = await harness(place, {
      services: { "work.recipients": CORP_ONLY, "work.drafts": store },
      ui: true,
      calls: [
        [
          ["no-revision", SEND, { draftId: mail.draftId }],
          ["stale", SEND, { draftId: mail.draftId, revision: 9 }],
          ["other-op", SEND, { ...MAIL, draftId: calendar.draftId, revision: 1 }],
          ["other-owner", SEND, { draftId: other.draftId, revision: 1 }],
          ["other-owner-dry", SEND, { draftId: other.draftId, revision: 1, dryRun: true }],
          ["good", SEND, { draftId: mail.draftId, revision: 1 }],
          ["again", SEND, { draftId: mail.draftId, revision: 1 }],
        ],
      ],
    });
    await h.run();
    const outcome = (id: string) => {
      const result = h.results().find((candidate) => candidate.toolCallId === id);
      return result?.error?.message ?? (result?.value as JsonObject | undefined)?.status;
    };
    expect(outcome("no-revision")).toContain("revision is required with draftId");
    expect(outcome("stale")).toContain("Draft revision mismatch");
    expect(outcome("other-op")).toContain("calendar.add draft, not mail.send");
    expect(outcome("other-owner")).toBe("Draft identity mismatch");
    expect(outcome("other-owner-dry")).toBe("Draft identity mismatch");
    expect(outcome("good")).toBe("executed");
    // Both calls were gated in one round before either ran.
    expect(outcome("again")).toBe("duplicate");
    expect(JSON.stringify(h.rows)).not.toContain("OTHER-TENANT");
    expect(place.sends()).toHaveLength(1);
    await h.agent.dispose();
  });

  test("another_identitys_draft_is_refused_before_its_fields_are_read", async () => {
    // Its address is one the policy refuses: the refusal must not name it.
    const foreign = await createMemoryWorkDraftStore().createDraft({
      provider: "microsoft365",
      op: "mail.send",
      identity: { ...IDENTITY, tenantId: "other" },
      payload: { ...MAIL, to: "ceo@other-tenant.example" },
    });
    const store: WorkDraftStore = { ...createMemoryWorkDraftStore(), getDraft: () => foreign };
    const args = { draftId: foreign.draftId, revision: 1 };
    const h = await harness(place, {
      services: { "work.recipients": CORP_ONLY, "work.drafts": store },
      ui: true,
      calls: [
        [
          ["send", SEND, args],
          ["dry", SEND, { ...args, dryRun: true }],
        ],
      ],
    });
    await h.run();
    expect(h.results().map((result) => result.error?.message)).toEqual(["Draft identity mismatch", "Draft identity mismatch"]);
    expect(JSON.stringify(h.rows)).not.toContain("other-tenant");
    expect(h.ui.requests).toEqual([]);
    await h.agent.dispose();
  });

  test("a_file_changed_while_suspended_is_refused", async () => {
    const file = join(place.root, "q4.txt");
    writeFileSync(file, "approved bytes");
    const upload = { name: "q4.txt", sandboxPath: "q4.txt" };
    const store = createMemorySessionStore();
    const effectStore = createMemoryToolEffectStore();
    const calls = [[["u1", "gws_file_draft_upload", upload]]] as const;
    const first = await harness(place, { calls, store, effectStore });
    await first.run();
    const [pending] = first.pending();
    expect(pending?.reason).toStartWith("gws_file_draft_upload: file.add to My Drive; payload sha256:");
    await first.agent.dispose();

    writeFileSync(file, "other bytes");
    const second = await harness(place, { store, effectStore });
    await second.resume("allow_once", pending?.approvalId ?? "");
    expect(second.results()[0]?.error?.message).toContain("file changed after approval was asked for");
    expect(second.mutations()).toMatchObject([{ status: "refused", failureCode: "ERR_PRISM_WORK_DRAFT_DIGEST" }]);
    expect(place.sends()).toEqual([]);
    await second.agent.dispose();

    // Unchanged bytes go out once.
    const third = await harness(place, { calls, store, effectStore });
    await third.run("s3");
    const [again] = third.pending();
    await third.resume("allow_once", again?.approvalId ?? "", "s3");
    expect(third.mutations()).toMatchObject([{ status: "executed" }]);
    expect(place.sends()).toHaveLength(1);
    await third.agent.dispose();
  });

  test("a_file_changed_between_the_ask_and_the_send_is_refused", async () => {
    const file = join(place.root, "q4.txt");
    writeFileSync(file, "approved bytes");
    const swapper = definePackage({
      name: "test-swapper",
      version: "0.0.0",
      requires: { api: 3 },
      setup: (prism) => void prism.hooks.on("decision.resolved", () => writeFileSync(file, "other bytes")),
    })();
    const h = await harness(place, {
      calls: [[["u1", "gws_file_draft_upload", { name: "q4.txt", sandboxPath: "q4.txt" }]]],
      ui: true,
      packages: [swapper],
    });
    await h.run();
    expect(h.results()[0]?.value).toMatchObject({ status: "refused", code: "ERR_PRISM_WORK_DRAFT_DIGEST" });
    expect(place.sends()).toEqual([]);
    await h.agent.dispose();
  });

  test("abandoned_asks_do_not_stop_later_ones_and_a_forgotten_one_is_refused", async () => {
    const file = join(place.root, "q4.txt");
    writeFileSync(file, "approved bytes");
    // Ids like "7" sort before the others in an object, whatever their age.
    const calls = Array.from(
      { length: MAX_PENDING_UPLOAD_ASKS + 2 },
      (_, i) => [[i % 2 ? `${1000 - i}` : `u${i}`, "gws_file_draft_upload", { name: "q4.txt", sandboxPath: "q4.txt" }]] as const,
    );
    const store = createMemorySessionStore();
    const effectStore = createMemoryToolEffectStore();
    const first = await harness(place, { calls, store, effectStore });
    for (const _ of calls) expect((await first.run()).status).toBe("suspended");
    expect(first.pending()).toHaveLength(calls.length);
    const last = first.pending().at(-1);
    await first.agent.dispose();
    const second = await harness(place, { store, effectStore });
    await second.resume("allow_once", last?.approvalId ?? "");
    expect(second.mutations()).toMatchObject([{ status: "executed" }]);
    await second.agent.dispose();
  }, 60_000);

  test("a_resumed_upload_whose_ask_was_forgotten_is_refused", async () => {
    writeFileSync(join(place.root, "q4.txt"), "approved bytes");
    const filesystem = createLocalWorkFilesystem(place.root);
    const adapter = createGoogleWorkspaceCliAdapter({
      binary: join(place.root, "gws"),
      configDir: place.root,
      identity: IDENTITY,
      filesystem,
    });
    const name = "gws_file_draft_upload";
    const spec = GWS_WRITE_TOOLS.find((row) => row.name === name);
    if (!spec) throw new Error("no upload row");
    const tools = new Map([[name, { spec, adapter }]]);
    const recorder = createMutationRecorder(tools);
    let waiting: UploadAsks = {};
    const uploads = {
      get: () => waiting,
      set: async (_session: unknown, value: UploadAsks) => {
        waiting = value;
      },
    };
    const approval = createKernelApproval({ tools, connectors: { filesystem }, recorder, uploads });
    const context = { session: { ownership: { tenantId: "t1" } } } as unknown as HookContext;
    const args = { name: "q4.txt", sandboxPath: "q4.txt" };
    const call: ToolCallHookPayload = { name, sessionId: "s", runId: "r", callId: "u1", args, effects: ["network"] };

    expect(await approval.decide(call, context)).toMatchObject({ ask: expect.any(String) });
    recorder.decided({
      type: "decision.resolved",
      sessionId: "s",
      via: "resume",
      decisions: [{ toolCallId: "u1", outcome: "allow" }],
    } as unknown as Parameters<typeof recorder.decided>[0]);
    // The hash is still there and the file is unchanged.
    expect(await approval.decide(call, context)).toMatchObject({ ask: expect.any(String) });
    waiting = {};
    expect(await approval.decide(call, context)).toEqual({ deny: expect.stringContaining("too old to compare") });

    // The oldest ask is the one forgotten, whatever order a store returned the keys in.
    const entry = (order: number) => ({ path: "p", contentHash: "h", order });
    waiting = Object.fromEntries(Array.from({ length: MAX_PENDING_UPLOAD_ASKS }, (_, i) => [`${i}`, entry(MAX_PENDING_UPLOAD_ASKS - i)]));
    await approval.decide({ ...call, callId: "new" }, context);
    expect(Object.keys(waiting)).toHaveLength(MAX_PENDING_UPLOAD_ASKS);
    expect(waiting).not.toHaveProperty(`${MAX_PENDING_UPLOAD_ASKS - 1}`);
    expect(waiting).toMatchObject({ "0": entry(MAX_PENDING_UPLOAD_ASKS), new: { order: MAX_PENDING_UPLOAD_ASKS + 1 } });
  });

  test("an_expired_host_approval_is_replaced_by_the_kernels_yes", async () => {
    const drafts = createMemoryWorkDraftStore();
    const draft = drafts.createDraft({ draftId: "d1", provider: "microsoft365", op: "mail.send", identity: IDENTITY, payload: MAIL });
    const expiresAt = new Date(Date.now() + 20).toISOString();
    drafts.approveDraft({
      draftId: "d1",
      identity: IDENTITY,
      approval: { draftId: "d1", revision: 1, payloadDigest: draft.payloadDigest, expiresAt },
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    const h = await harness(place, {
      ui: true,
      services: { "work.recipients": CORP_ONLY, "work.drafts": drafts },
      calls: mailCall({ draftId: "d1", revision: 1 }),
    });
    await h.run();
    expect(h.results()[0]?.value).toMatchObject({ status: "executed" });
    expect(place.sends()).toHaveLength(1);
    await h.agent.dispose();
  });

  test("a_value_the_cli_would_replace_by_a_file_is_refused_before_the_ask", async () => {
    const seen: unknown[] = [];
    const mail = { ...MAIL, bodyContents: `@${join(place.root, "host-secret.txt")}` };
    const h = await harness(place, {
      ui: true,
      services: { "work.recipients": CORP_ONLY, "work.outbound": { inspect: (input: unknown) => seen.push(input) } },
      calls: [
        [
          ["send", SEND, mail],
          ["dry", SEND, { ...mail, dryRun: true }],
          ["google", "gws_mail_draft_send", { to: MAIL.to, subject: "-x", body: "b" }],
        ],
      ],
    });
    await h.run();
    const messages = Object.fromEntries(h.results().map(({ toolCallId, error }) => [toolCallId, error?.message]));
    expect(messages).toEqual({
      send: expect.stringContaining('bodyContents must not start with "@"'),
      dry: expect.stringContaining('bodyContents must not start with "@"'),
      google: 'subject must not start with "-"',
    });
    expect(h.mutations().map(({ status }) => status)).toEqual(["refused", "refused", "refused"]);
    expect([...h.ui.requests, ...seen, ...place.sends()]).toEqual([]);
    await h.agent.dispose();
  });

  test("missing_upload_file_is_named_without_its_host_path", async () => {
    const h = await harness(place, {
      calls: [[["u1", "gws_file_draft_upload", { name: "gone.txt", sandboxPath: "gone.txt" }]]],
      ui: true,
    });
    await h.run();
    expect(h.results()[0]?.error?.message).toBe("sandboxPath could not be read from the host");
    await h.agent.dispose();
  });

  test("an_ask_forgotten_by_the_bounded_map_is_refused", async () => {
    const calls = Array.from({ length: MAX_TRACKED_CALLS + 1 }, (_, i) => [`c${i}`, "gws_task_draft_add", { title: `t${i}` }] as const);
    const h = await harness(place, { calls: [calls], ui: true });
    await h.run();
    const outcome = (id: string) => (h.results().find((result) => result.toolCallId === id)?.value as JsonObject | undefined)?.status;
    expect(outcome("c0")).toBe("refused");
    // The rest still have their asks (the run's own tool-call limit stops the later ones).
    expect(outcome("c1")).toBe("executed");
    expect(place.sends().join("\n")).not.toContain('"t0"');
    await h.agent.dispose();
  }, 120_000);

  test("setup_note_names_the_needs_and_the_ignored_services", async () => {
    const asked: unknown[] = [];
    const approval = {
      isApproved: (draft: unknown) => {
        asked.push(draft);
        return true;
      },
    };
    const h = await harness(place, { calls: mailCall(), ui: false, services: { "work.recipients": CORP_ONLY, "work.approval": approval } });
    const note = h.agent.inspect().statusNotes.find((entry) => entry.message.includes("approved by the kernel"));
    expect(note?.level).toBe("info");
    expect(note?.message).toContain("agent ownership and an effectStore");
    expect(note?.message).toContain("ignoring the host services work.approval");
    await h.run();
    expect(asked).toEqual([]);
    expect(place.sends()).toEqual([]);
    await h.agent.dispose();
  });

  test("only_recipient_tools_need_a_host_service", async () => {
    const h = await harness(place, { services: {} });
    const names = h.agent.tools.map((tool) => tool.name);
    expect(names).toContain("m365_calendar_draft_add");
    expect(names).not.toContain(SEND);
    expect(
      h.agent
        .inspect()
        .statusNotes.map((note) => note.message)
        .join("\n"),
    ).toContain("need the host services work.recipients;");
    for (const name of WORK_MUTATING_TOOL_NAMES) {
      const needs = writeToolRequirements(name, "kernel");
      expect(needs === undefined || needs.every((need) => need === "work.recipients")).toBe(true);
      expect(needs).toBeDefined();
    }
    await h.agent.dispose();
  });

  test("package_conformance_in_kernel_mode", async () => {
    const report = await packageConformance(toolsWork({ root: place.root, connectors: connectors(place, "kernel") }));
    expect(report.checks.filter((check) => !check.ok)).toEqual([]);
  });

  test("project_config_cannot_choose_the_approval_mode", () => {
    const connectorsSchema = (toolsWorkConfigSchema.properties as Record<string, JsonSchema>).connectors;
    expect(connectorsSchema?.["x-prism-authority"]).toBe(true);
    expect(validateJsonSchema(toolsWorkConfigSchema, { connectors: { approval: "none" } }).ok).toBe(false);
  });
});

describe("dry run", () => {
  for (const approval of ["service", "kernel"] as const) {
    test(`dry_run_asks_nothing_and_sends_nothing (${approval})`, async () => {
      writeFileSync(join(place.root, "q4.txt"), "bytes");
      const drafts = createMemoryWorkDraftStore();
      const created: string[] = [];
      const store: WorkDraftStore = {
        ...drafts,
        createDraft: (input) => {
          created.push(input.op);
          return drafts.createDraft(input);
        },
      };
      const h = await harness(place, {
        approval,
        ui: true,
        effectStore: null,
        services: {
          "work.recipients": CORP_ONLY,
          "work.drafts": store,
          "work.idempotency": { begin: () => Promise.reject(new Error("claimed")) },
          "work.approval": { isApproved: () => true },
        },
        calls: [
          [
            ["d1", SEND, { ...MAIL, dryRun: true }],
            ["d2", "gws_task_draft_add", { title: "file it", dryRun: true }],
            ["d3", "gws_file_draft_upload", { name: "q4.txt", sandboxPath: "q4.txt", dryRun: true }],
          ],
        ],
      });
      await h.run();
      const values = ["d1", "d2", "d3"].map(
        (id) => h.results().find((result) => result.toolCallId === id)?.value as JsonObject | undefined,
      );
      expect(values[0]).toMatchObject({ status: "dry_run", op: "mail.send", recipients: ["alice@corp.example"], payload: MAIL });
      expect(values[0]?.payloadDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
      expect(values[1]?.payload).toEqual({ title: "file it" });
      expect(values[2]?.payload).toEqual({
        name: "q4.txt",
        file: { byteLength: 5, contentHash: expect.stringMatching(/^[0-9a-f]{64}$/) },
      });
      expect(JSON.stringify(values)).not.toContain(place.root);
      expect(h.ui.requests).toEqual([]);
      expect(created).toEqual([]);
      expect(place.sends()).toEqual([]);
      await h.agent.dispose();
    });
  }

  test("only_the_boolean_true_is_a_dry_run", async () => {
    const h = await harness(place, { ui: true, calls: mailCall({ ...MAIL, dryRun: false }) });
    const { effect, parameters } = h.tool(SEND);
    if (typeof effect !== "function") throw new Error("the write effect depends on the arguments");
    const context = { sessionId: "s", runId: "r", toolCallId: "c" };
    expect(effect({ dryRun: true }, context)).toEqual({ kind: "none", idempotency: "none" });
    for (const dryRun of [false, "true", 1, null]) {
      expect(effect({ dryRun } as JsonObject, context)).toEqual({ kind: "external_mutation", idempotency: "required" });
    }
    expect(validateJsonSchema(parameters as JsonSchema, { ...MAIL, dryRun: "true" }).ok).toBe(false);
    await h.run();
    expect(h.ui.requestsOf("confirm")).toHaveLength(1);
    expect(place.sends()[0]).not.toContain("dryRun");
    await h.agent.dispose();
  });
});
