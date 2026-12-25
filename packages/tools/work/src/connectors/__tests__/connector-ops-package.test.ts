import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createMemorySessionStore, createMemoryToolEffectStore, type JsonObject } from "@arnilo/prism";
import { connectors, harness, type Workplace, workplace } from "./write-fixture.js";

// The newer connector operations through the whole package: which tools register, and the kernel's approval.

let place: Workplace;
beforeEach(() => {
  place = workplace();
});
afterEach(() => place.close());

const event = (...guests: string[]) => ({ id: "e1", summary: "SECRET-TITLE", attendees: guests.map((email) => ({ email })) });
const message = (from: string) => ({ threadId: "t1", payload: { headers: [{ name: "From", value: from }] } });
/** The CLI calls that change something. */
const writes = () => place.sends().filter((line) => !/ (get|list) /.test(line));

describe("connector operations in the package", () => {
  test("unsupported_op_is_not_registered_and_noted", async () => {
    const { microsoft365, google } = connectors(place);
    const m365Ops = ["version", "mail.list", "mail.reply", "calendar.update", "mail.attachment.get", "file.get"];
    const h = await harness(place, {
      connectorConfig: {
        microsoft365: { ...microsoft365, credential: "env:PRISM_TEST_WORK_WRITE_TOKEN", allowedOps: m365Ops },
        google: { ...google, credential: "env:PRISM_TEST_WORK_WRITE_TOKEN", allowedOps: ["version", "mail.reply", "file.get"] },
      },
    });
    const names = h.agent.tools.map(({ name }) => name).filter((name) => /^(m365|gws)_/.test(name));
    expect(names.sort()).toEqual(["gws_mail_draft_reply", "m365_mail_list"]);
    const notes = h.agent.inspect().statusNotes.filter((note) => note.level === "warn" && note.message.includes("cannot run"));
    expect(notes.map((note) => note.message)).toEqual([
      expect.stringContaining("the m365 CLI cannot run mail.reply, calendar.update, mail.attachment.get, file.get; not registering"),
      expect.stringContaining("the gws CLI cannot run file.get; not registering"),
    ]);
    await h.agent.dispose();
  });

  test("a download goes to the host's artifact store when it provides one", async () => {
    const { google } = connectors(place);
    place.answer("messages get", {
      payload: { parts: [{ partId: "1", filename: "Q4.pdf", body: { size: 3, data: Buffer.from("pdf").toString("base64url") } }] },
    });
    const stored: string[] = [];
    const artifacts = {
      createRef: (input: JsonObject) => ({ artifactId: "a1", mime: input.mime, hash: input.contentHash }),
      bodies: { put: async (_ref: unknown, bytes: Uint8Array) => void stored.push(Buffer.from(bytes).toString()) },
    };
    const h = await harness(place, {
      calls: [[["c1", "gws_mail_attachment_get", { messageId: "m1", attachmentId: "1" }]]],
      services: { "work.artifacts": artifacts, "work.scanInbound": () => undefined },
      connectorConfig: { google: { ...google, credential: "env:PRISM_TEST_WORK_WRITE_TOKEN" } },
    });
    await h.run();
    expect(h.results()[0]?.value).toMatchObject({ name: "Q4.pdf", byteLength: 3, artifact: { mime: "application/octet-stream" } });
    expect(stored).toEqual(["pdf"]);
    await h.agent.dispose();
  });
});

describe("the kernel's approval of a write on a message or event", () => {
  test("calendar_delete_is_a_write_and_asks_in_kernel_mode", async () => {
    place.answer("events get", event("ann@corp.example"));
    const store = createMemorySessionStore();
    const effectStore = createMemoryToolEffectStore();
    const first = await harness(place, { calls: [[["d1", "gws_calendar_draft_delete", { eventId: "e1" }]]], store, effectStore });
    await first.run();
    const [pending] = first.pending();
    expect(pending?.reason).toStartWith("gws_calendar_draft_delete: calendar.delete to e1, notifying ann@corp.example; payload sha256:");
    expect(pending?.reason).not.toContain("SECRET-TITLE");
    expect(writes()).toEqual([]);
    await first.agent.dispose();

    const second = await harness(place, { store, effectStore });
    await second.resume("allow_once", pending?.approvalId ?? "");
    expect(second.mutations()).toMatchObject([{ status: "executed" }]);
    expect(writes()).toHaveLength(1);
    expect(writes()[0]).toStartWith("calendar events delete --params");
    await second.agent.dispose();
  });

  test("a guest invited while the run is suspended is not notified", async () => {
    place.answer("events get", event("ann@corp.example"));
    const store = createMemorySessionStore();
    const effectStore = createMemoryToolEffectStore();
    const first = await harness(place, { calls: [[["d1", "gws_calendar_draft_delete", { eventId: "e1" }]]], store, effectStore });
    await first.run();
    const [pending] = first.pending();
    await first.agent.dispose();

    place.answer("events get", event("ann@corp.example", "bob@corp.example"));
    const second = await harness(place, { store, effectStore });
    await second.resume("allow_once", pending?.approvalId ?? "");
    expect(second.results()[0]?.error?.message).toContain("changed after approval was asked for");
    expect(writes()).toEqual([]);
    await second.agent.dispose();
  });

  test("a reply is asked for with its recipient, and refused when the recipient changed", async () => {
    place.answer("messages get", message("ann@corp.example"));
    const calls = [[["r1", "gws_mail_draft_reply", { messageId: "m1", body: "SECRET-BODY" }]]] as const;
    const store = createMemorySessionStore();
    const effectStore = createMemoryToolEffectStore();
    const first = await harness(place, { calls, store, effectStore });
    await first.run();
    const [pending] = first.pending();
    expect(pending?.reason).toStartWith("gws_mail_draft_reply: mail.reply to ann@corp.example; payload sha256:");
    await first.agent.dispose();

    place.answer("messages get", message("bob@corp.example"));
    const second = await harness(place, { store, effectStore });
    await second.resume("allow_once", pending?.approvalId ?? "");
    expect(second.results()[0]?.error?.message).toContain("changed after approval was asked for");
    expect(writes()).toEqual([]);
    await second.agent.dispose();

    place.answer("messages get", message("ann@corp.example"));
    const third = await harness(place, { calls, store, effectStore });
    await third.run("s2");
    await third.resume("allow_once", third.pending()[0]?.approvalId ?? "", "s2");
    expect(third.mutations()).toMatchObject([{ status: "executed" }]);
    expect(writes()).toHaveLength(1);
    // The ask and the audit record name nothing of the content or the credential.
    const observed = JSON.stringify([third.pending(), third.mutations(), third.agent.inspect()]);
    expect(observed).not.toContain("SECRET-BODY");
    expect(observed).not.toContain("prism-work-write-token");
    await third.agent.dispose();
  });

  test("a denied guest is refused before anyone is asked", async () => {
    place.answer("events get", event("eve@evil.example"));
    const h = await harness(place, { ui: true, calls: [[["d1", "gws_calendar_draft_delete", { eventId: "e1" }]]] });
    await h.run();
    expect(h.results()[0]?.error?.message).toContain("External recipient denied: eve@evil.example");
    expect(h.ui.requests).toEqual([]);
    expect(writes()).toEqual([]);
    await h.agent.dispose();
  });

  test("a read that fails just before the send is known not to have sent and can be tried again", async () => {
    place.answer("events get", event("ann@corp.example"));
    const breaker = {
      confirm: () => {
        place.breakCli();
        return true;
      },
    };
    const h = await harness(place, {
      calls: [[["d1", "gws_calendar_draft_delete", { eventId: "e1" }]]],
      ui: true,
      services: {
        "work.recipients": { allow: () => true },
        // Runs after the approval, just before the last read of the event.
        "work.outbound": { inspect: () => (breaker.confirm() ? { action: "allow" } : { action: "deny" }) },
      },
    });
    await h.run();
    expect(h.results()[0]?.value).toMatchObject({ status: "refused", code: "ERR_PRISM_WORK_CLI", retryable: true });
    expect(writes()).toEqual([]);
    expect(readFileSync(join(place.root, "calls.log"), "utf8")).not.toContain("events delete");
    await h.agent.dispose();
  });
});
