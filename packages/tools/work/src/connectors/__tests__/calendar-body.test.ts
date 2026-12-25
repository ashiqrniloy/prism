import { describe, expect, it } from "bun:test";
import type { JsonObject, ToolDefinition, ToolExecutionContext } from "@arnilo/prism";
import type { AgentIdentity } from "../identity.js";
import {
  createGoogleWorkspaceCliAdapter,
  createGoogleWorkspaceHttpAdapter,
  createMemoryIdempotencyStore,
  createMicrosoft365CliAdapter,
  createMicrosoft365HttpAdapter,
  createWorkTools,
  type WorkToolsOptions,
} from "../index.js";

const identity: AgentIdentity = {
  tenantId: "corp",
  userId: "me",
  principal: { kind: "user", id: "me" },
  scopes: ["Calendars.ReadWrite"],
  issuedAt: new Date(Date.now() - 1000).toISOString(),
  verified: true,
};
const token = { tokenProvider: { tokenEnv: () => ({ TOKEN: "t" }) }, accessEnvVar: "TOKEN" };

/** Tools on one adapter, with every write approved; `writes` are the JSON bodies or argvs sent. */
function tools(kind: "graph" | "google" | "m365" | "gws", answer: () => unknown, options: Partial<WorkToolsOptions> = {}) {
  const writes: unknown[] = [];
  let reads = 0;
  const fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    if ((init?.method ?? "GET") === "GET") reads += 1;
    else writes.push(JSON.parse(String(init?.body ?? "null")));
    return Response.json(answer());
  }) as typeof globalThis.fetch;
  const runner = {
    async exec(argv: readonly string[]) {
      if (argv[0]?.endsWith("version")) return { exitCode: 0, stdout: '"12.1.0"', stderr: "" };
      if (!argv.includes("get") && !argv.includes("list")) writes.push(argv);
      return { exitCode: 0, stdout: JSON.stringify(answer()), stderr: "" };
    },
  };
  const cli = { binary: `/usr/bin/${kind}`, identity, configDir: "/tmp/prism-calendar-body", runner };
  const adapter = {
    graph: () => ({ microsoft365: createMicrosoft365HttpAdapter({ identity, ...token, fetch }) }),
    google: () => ({ googleWorkspace: createGoogleWorkspaceHttpAdapter({ identity, ...token, fetch }) }),
    m365: () => ({ microsoft365: createMicrosoft365CliAdapter(cli) }),
    gws: () => ({ googleWorkspace: createGoogleWorkspaceCliAdapter(cli) }),
  }[kind]();
  const defined: readonly ToolDefinition[] = createWorkTools({
    idempotencyStore: createMemoryIdempotencyStore(),
    approval: { isApproved: () => true },
    externalRecipients: { allow: () => true },
    ...adapter,
    ...options,
  });
  let calls = 0;
  const call = async (name: string, args: JsonObject) => {
    calls += 1;
    const context: ToolExecutionContext = { sessionId: "s", runId: "r", toolCallId: `c${calls}`, idempotencyKey: `k${calls}` };
    return (await defined.find((tool) => tool.name === name)?.execute(args, context))?.value as JsonObject;
  };
  return { call, writes, reads: () => reads, tool: (name: string) => defined.find((tool) => tool.name === name) };
}

describe("event times", () => {
  const LOCAL = { start: "2026-10-01T09:00:00+02:00", end: "2026-10-01T10:30+02:00" };
  const outlook = () => ({ id: "e1", isOrganizer: true, attendees: [] });

  it("outlook_times_are_sent_as_the_utc_moment", async () => {
    const graph = tools("graph", outlook);
    await graph.call("m365_calendar_draft_update", { eventId: "e1", ...LOCAL });
    await graph.call("m365_calendar_draft_add", { subject: "Plan", ...LOCAL });
    const sent = {
      start: { dateTime: "2026-10-01T07:00:00", timeZone: "UTC" },
      end: { dateTime: "2026-10-01T08:30:00", timeZone: "UTC" },
    };
    expect(graph.writes).toEqual([sent, { subject: "Plan", ...sent }]);
    const m365 = tools("m365", outlook);
    await m365.call("m365_calendar_draft_add", { subject: "Plan", ...LOCAL });
    expect(m365.writes[0]).toContain("--start=2026-10-01T07:00:00");
    expect(m365.writes[0]).toContain("--end=2026-10-01T08:30:00");
    const google = tools("google", () => ({ id: "e1" }));
    await google.call("gws_calendar_draft_add", { summary: "Plan", ...LOCAL });
    expect(google.writes[0]).toEqual({
      summary: "Plan",
      start: { dateTime: "2026-10-01T09:00:00+02:00" },
      end: { dateTime: "2026-10-01T10:30:00+02:00" },
    });
  });

  it("a_time_without_an_offset_is_refused_before_anything_is_asked", async () => {
    for (const start of ["2026-10-01T09:00:00", "2026-10-01", "tomorrow", "2026-02-30T09:00:00Z", "2026-10-01T25:00:00Z"]) {
      for (const [kind, name] of [
        ["graph", "m365_calendar_draft_update"],
        ["google", "gws_calendar_draft_update"],
      ] as const) {
        const { call, writes, reads } = tools(kind, outlook);
        await expect(call(name, { eventId: "e1", start })).rejects.toMatchObject({
          code: "ERR_PRISM_WORK_INPUT",
          message: expect.stringContaining("start must be a date and time with its UTC offset"),
        });
        expect([writes.length, reads()]).toEqual([0, 0]);
      }
    }
  });

  it("a_listed_outlook_time_says_its_zone_and_can_be_sent_back", async () => {
    const at = (dateTime: string, timeZone: string) => ({ dateTime, timeZone });
    const event = (start: JsonObject) => () => ({ value: [{ id: "e1", start, end: start }] });
    const utc = tools("graph", event(at("2026-10-01T07:00:00.0000000", "UTC")));
    const page = (await utc.call("m365_calendar_list", {})) as unknown as { items: readonly JsonObject[] };
    expect(page.items[0]).toMatchObject({ start: "2026-10-01T07:00:00Z", end: "2026-10-01T07:00:00Z" });
    expect(page.items[0]).not.toHaveProperty("timeZone");
    await utc.call("m365_calendar_draft_add", { subject: "S", start: page.items[0]?.start ?? "", end: page.items[0]?.end ?? "" });
    expect(utc.writes[0]).toMatchObject({ start: { dateTime: "2026-10-01T07:00:00" } });
    const other = tools("graph", event(at("2026-10-01T09:00:00", "W. Europe Standard Time")));
    expect(await other.call("m365_calendar_list", {})).toMatchObject({
      items: [{ start: "2026-10-01T09:00:00", timeZone: "W. Europe Standard Time" }],
    });
  });
});

describe("the guest list of an update", () => {
  const googleRoom = { email: "c_1@resource.calendar.google.com", resource: true, responseStatus: "accepted" };
  const ann = { email: "Ann@corp.example", responseStatus: "accepted", additionalGuests: 2, comment: "Bringing two\n- Ann" };
  const update = {
    eventId: "e1",
    attendees: [{ email: "ann@corp.example" }, { email: googleRoom.email }, { email: "new@corp.example" }],
  };

  it("a_google_guest_who_stays_keeps_the_answer", async () => {
    const event = () => ({ id: "e1", organizer: { email: "me@corp.example", self: true }, attendees: [ann, googleRoom] });
    const google = tools("google", event);
    await google.call("gws_calendar_draft_update", update);
    const attendees = [ann, googleRoom, { email: "new@corp.example" }];
    expect(google.writes).toEqual([{ attendees }]);
    // The draft and the last check: the entries come from the reads that are made anyway.
    expect(google.reads()).toBe(2);
    const gws = tools("gws", event);
    await gws.call("gws_calendar_draft_update", update);
    const argv = gws.writes[0] as string[];
    expect(JSON.parse(argv[argv.indexOf("--json") + 1] ?? "")).toEqual({ attendees });
    await google.call("gws_calendar_draft_update", { eventId: "e1", attendees: [{ email: "ann@corp.example", optional: true }] });
    expect(google.writes[1]).toEqual({ attendees: [{ ...ann, optional: true }] });
  });

  it("an_outlook_room_stays_a_room", async () => {
    const entry = (address: string, type: string) => ({ emailAddress: { address, name: address }, type, status: { response: "accepted" } });
    const room = entry("room1@corp.example", "resource");
    const bob = entry("bob@corp.example", "optional");
    const graph = tools("graph", () => ({ id: "e1", isOrganizer: true, attendees: [room, bob] }));
    const emails = (optional: boolean): JsonObject[] => [
      { email: "room1@corp.example", optional },
      { email: "bob@corp.example", optional },
      { email: "new@corp.example" },
    ];
    await graph.call("m365_calendar_draft_update", { eventId: "e1", attendees: emails(false) });
    expect(graph.writes[0]).toEqual({
      attendees: [room, { ...bob, type: "required" }, { emailAddress: { address: "new@corp.example" }, type: "required" }],
    });
    await graph.call("m365_calendar_draft_update", { eventId: "e1", attendees: [{ email: "bob@corp.example" }] });
    expect(graph.writes[1]).toEqual({ attendees: [bob] });
    const listed = tools("graph", () => ({ value: [{ id: "e1", attendees: [room] }] }));
    expect(await listed.call("m365_calendar_list", {})).toMatchObject({
      items: [{ attendees: [{ email: "room1@corp.example", resource: true, response: "accepted" }] }],
    });
  });

  it("an_answer_after_the_draft_does_not_stop_the_send_and_the_draft_does_not_hold_it", async () => {
    let ready = false;
    let response = "needsAction";
    const event = () => ({
      id: "e1",
      organizer: { email: "me@corp.example", self: true },
      attendees: [{ ...ann, responseStatus: response }],
    });
    const google = tools("google", event, { approval: { isApproved: () => ready } });
    const preview = await google.call("gws_calendar_draft_update", { ...update, dryRun: true });
    expect(JSON.stringify(preview)).not.toContain("Bringing two");
    const draft = await google.call("gws_calendar_draft_update", update);
    ready = true;
    response = "declined";
    const resume = { draftId: draft.draftId as string, revision: draft.revision as number };
    expect(await google.call("gws_calendar_draft_update", resume)).toMatchObject({ status: "executed" });
    expect(google.writes[0]).toMatchObject({ attendees: [{ ...ann, responseStatus: "declined" }, {}, {}] });
  });
});

describe("what a download declares", () => {
  const scanInbound = () => undefined;
  const filesystem = {
    root: "/",
    readFile: () => Promise.reject(new Error("unused")),
    writeFile: () => Promise.reject(new Error("unused")),
  };
  const DOWNLOADS = [
    ["graph", "m365_file_get"],
    ["graph", "m365_mail_attachment_get"],
    ["google", "gws_file_get"],
    ["google", "gws_mail_attachment_get"],
  ] as const;

  it("a_download_that_can_write_a_file_declares_write", () => {
    const context: ToolExecutionContext = { sessionId: "s", runId: "r", toolCallId: "c" };
    for (const [kind, name] of DOWNLOADS) {
      const writing = tools(kind, () => ({}), { scanInbound, filesystem }).tool(name);
      expect(writing?.effects, name).toEqual(["network", "write"]);
      const { effect } = writing ?? {};
      if (typeof effect !== "function") throw new Error(`${name}: the effect depends on destPath`);
      expect(effect({ id: "f", destPath: "a.pdf" }, context)).toMatchObject({ kind: "external_mutation" });
      expect(effect({ id: "f" }, context)).toMatchObject({ kind: "none" });
      expect(tools(kind, () => ({}), { scanInbound }).tool(name)?.effects, name).toEqual(["network"]);
    }
    expect(tools("graph", () => ({}), { scanInbound, filesystem }).tool("m365_mail_get")?.effects).toEqual(["network"]);
  });
});
