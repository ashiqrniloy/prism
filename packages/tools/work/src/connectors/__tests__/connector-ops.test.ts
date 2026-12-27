import { describe, expect, it } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JsonObject, ToolDefinition, ToolExecutionContext } from "@arnilo/prism";
import { createLocalWorkFilesystem } from "../../tools/local-filesystem.js";
import type { AgentIdentity } from "../identity.js";
import {
  createGoogleWorkspaceCliAdapter,
  createGoogleWorkspaceHttpAdapter,
  createMemoryIdempotencyStore,
  createMicrosoft365CliAdapter,
  createMicrosoft365HttpAdapter,
  createWorkTools,
  type WorkInboundFile,
  type WorkLimits,
  type WorkToolsOptions,
} from "../index.js";

const identity: AgentIdentity = {
  tenantId: "corp",
  userId: "me",
  principal: { kind: "user", id: "me" },
  scopes: ["Mail.Send"],
  issuedAt: new Date(Date.now() - 1000).toISOString(),
  verified: true,
};
const CORP = { allow: (address: string) => address.endsWith("@corp.example") };

interface Sent {
  readonly method: string;
  readonly url: URL;
  readonly body: JsonObject | undefined;
}
type Answer = (request: Sent) => object;

/** A recorded HTTP provider: every request, answered by `answer`. */
function http(answer: Answer) {
  const sent: Sent[] = [];
  const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof URL ? input.href : typeof input === "string" ? input : input.url);
    const request = { method: init?.method ?? "GET", url, body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined };
    sent.push(request);
    const answered = answer(request);
    return answered instanceof Response ? answered : Response.json(answered);
  }) as typeof globalThis.fetch;
  return { sent, fetch, writes: () => sent.filter(({ method }) => method !== "GET") };
}

const token = { tokenProvider: { tokenEnv: () => ({ TOKEN: "secret-token" }) }, accessEnvVar: "TOKEN" };
const approved: Partial<WorkToolsOptions> = { approval: { isApproved: () => true }, externalRecipients: CORP };

function graph(answer: Answer, options: Partial<WorkToolsOptions> = {}, limits: WorkLimits = {}) {
  const provider = http(answer);
  const microsoft365 = createMicrosoft365HttpAdapter({ identity, ...token, fetch: provider.fetch, limits });
  return { ...provider, call: caller({ microsoft365, limits, ...options }) };
}

function google(answer: Answer, options: Partial<WorkToolsOptions> = {}, limits: WorkLimits = {}) {
  const provider = http(answer);
  const googleWorkspace = createGoogleWorkspaceHttpAdapter({ identity, ...token, fetch: provider.fetch, limits });
  return { ...provider, call: caller({ googleWorkspace, limits, ...options }) };
}

/** A CLI adapter whose runner answers with JSON and records each argv, without the version probe. */
function cli(kind: "m365" | "gws", answer: (argv: readonly string[]) => unknown, options: Partial<WorkToolsOptions> = {}) {
  const ran: string[][] = [];
  const runner = {
    async exec(argv: readonly string[]) {
      if (argv[0] === "version" || argv[0] === "--version") return { exitCode: 0, stdout: '"12.1.0"', stderr: "" };
      ran.push([...argv]);
      const value = answer(argv);
      return { exitCode: 0, stdout: value === undefined ? "" : JSON.stringify(value), stderr: "" };
    },
  };
  const common = { binary: `/usr/bin/${kind}`, identity, configDir: "/tmp/prism-connector-ops", runner };
  const adapter =
    kind === "m365" ? { microsoft365: createMicrosoft365CliAdapter(common) } : { googleWorkspace: createGoogleWorkspaceCliAdapter(common) };
  return { ran, call: caller({ ...adapter, ...options }) };
}

function caller(options: WorkToolsOptions) {
  const tools: readonly ToolDefinition[] = createWorkTools({ idempotencyStore: createMemoryIdempotencyStore(), ...options });
  let calls = 0;
  return async (name: string, args: JsonObject): Promise<JsonObject> => {
    const tool = tools.find((candidate) => candidate.name === name);
    if (!tool) throw new Error(`${name} is not registered`);
    calls += 1;
    const context: ToolExecutionContext = { sessionId: "s", runId: "r", toolCallId: `c${calls}`, idempotencyKey: `k${calls}` };
    return (await tool.execute(args, context)).value as JsonObject;
  };
}

/** The headers and body of the raw message a Gmail send carried. */
function rawMail(body: JsonObject | undefined): string {
  return Buffer.from(String(body?.raw), "base64url").toString("utf8");
}

const params = (argv: readonly string[] | undefined, name = "--params") => JSON.parse(argv?.[(argv?.indexOf(name) ?? -2) + 1] ?? "null");

describe("mail search", () => {
  it("graph_mail_search_lists_matches", async () => {
    const next = "https://graph.microsoft.com/v1.0/me/messages?$skiptoken=abc";
    const { call, sent } = graph(({ url }) =>
      url.searchParams.has("$skiptoken")
        ? { value: [{ id: "m2" }] }
        : { value: [{ id: "m1", subject: "Q4", from: { emailAddress: { address: "a@x.example" } } }], "@odata.nextLink": next },
    );
    const page = await call("m365_mail_search", { query: 'subject:"Q4 \\ plan"', maxResults: 5 });
    expect(sent[0]?.url.pathname).toBe("/v1.0/me/messages");
    expect(sent[0]?.url.searchParams.get("$search")).toBe('"subject:\\"Q4 \\\\ plan\\""');
    expect(sent[0]?.url.searchParams.get("$top")).toBe("5");
    expect(page).toMatchObject({ items: [{ resourceId: "m1", subject: "Q4", from: "a@x.example" }], untrusted: true });
    const second = await call("m365_mail_search", { query: "Q4", cursor: page.nextCursor as string });
    expect(second).toMatchObject({ items: [{ resourceId: "m2" }] });
    expect(second.nextCursor).toBeUndefined();
  });

  it("gmail_search_passes_the_query", async () => {
    const { call, sent } = google(() => ({ messages: [{ id: "m1", threadId: "t1" }], nextPageToken: "p2" }));
    const page = await call("gws_mail_search", { query: "from:finance newer_than:7d" });
    expect(sent[0]?.url.searchParams.get("q")).toBe("from:finance newer_than:7d");
    expect(page).toMatchObject({ items: [{ resourceId: "m1" }] });
    await call("gws_mail_search", { query: "from:finance", cursor: page.nextCursor as string });
    expect(sent[1]?.url.searchParams.get("pageToken")).toBe("p2");

    const command = cli("gws", () => ({ messages: [{ id: "m1" }], nextPageToken: "p2" }));
    expect((await command.call("gws_mail_search", { query: "from:finance" })).nextCursor).toBeString();
    // A full page is asked for, so no message is cut between two pages.
    expect(params(command.ran[0])).toEqual({
      userId: "me",
      q: "from:finance",
      maxResults: 50,
      fields: "messages(id,threadId,snippet),nextPageToken",
    });
    expect(command.ran[0]).not.toContain("--fields");
  });

  it("the m365 CLI search asks for at most 25 messages and pages by offset", async () => {
    const answer = {
      searchTerms: ["q4"],
      hitsContainers: [{ hits: [{ hitId: "m1", resource: { subject: "Q4" } }], total: 40, moreResultsAvailable: true }],
    };
    const { call, ran } = cli("m365", () => answer);
    const page = await call("m365_mail_search", { query: "q4 @meusername", maxResults: 50 });
    expect(ran[0]).toEqual([
      ...["search", "--output", "json", "--scopes=message", "--queryText=q4 @meusername", "--startIndex=0", "--pageSize=25"],
    ]);
    expect(page).toMatchObject({ items: [{ resourceId: "m1", subject: "Q4" }] });
    await call("m365_mail_search", { query: "q4 @meusername", cursor: page.nextCursor as string });
    expect(ran[1]).toContain("--startIndex=25");
  });

  it("refuses an empty or oversized query and a foreign cursor", async () => {
    const { call, sent } = graph(() => ({ value: [] }));
    await expect(call("m365_mail_search", { query: "  " })).rejects.toMatchObject({ code: "ERR_PRISM_WORK_INPUT" });
    await expect(call("m365_mail_search", { query: "x".repeat(1025) })).rejects.toMatchObject({ code: "ERR_PRISM_WORK_INPUT" });
    await expect(call("m365_file_search", { query: "x", cursor: "n:-5" })).rejects.toThrow();
    expect(sent).toEqual([]);
  });
});

describe("file search", () => {
  const hits = (moreResultsAvailable: boolean) => ({
    value: [
      {
        hitsContainers: [
          {
            moreResultsAvailable,
            hits: [
              {
                hitId: "f1",
                resource: { name: "plan.docx", webUrl: "https://corp.sharepoint.com/plan.docx", parentReference: { driveId: "b!d1" } },
              },
            ],
          },
        ],
      },
    ],
  });

  it("sharepoint_search_returns_drive_items", async () => {
    const { call, sent } = graph(({ body }) => hits(JSON.stringify(body).includes('"from":0')));
    const page = await call("m365_file_search", { query: "plan", maxResults: 10 });
    expect(sent[0]?.url.pathname).toBe("/v1.0/search/query");
    expect(sent[0]?.body).toEqual({
      requests: [{ entityTypes: ["driveItem"], query: { queryString: "plan" }, from: 0, size: 10 }],
    });
    expect(page).toMatchObject({
      items: [{ resourceId: "f1", name: "plan.docx", driveId: "b!d1", url: "https://corp.sharepoint.com/plan.docx" }],
    });
    const last = await call("m365_file_search", { query: "plan", maxResults: 10, cursor: page.nextCursor as string });
    expect(sent[1]?.body).toMatchObject({ requests: [{ from: 10 }] });
    expect(last.nextCursor).toBeUndefined();
  });

  it("a search POST is retried like a read, a write is not", async () => {
    let failures = 1;
    const busy = () => new Response(null, { status: 503, headers: { "retry-after": "0" } });
    const search = graph(() => (failures-- > 0 ? busy() : hits(false)));
    await search.call("m365_file_search", { query: "plan" });
    expect(search.sent).toHaveLength(2);
    const send = graph(busy, approved);
    await expect(send.call("m365_mail_draft_send", { to: "a@corp.example", subject: "s", bodyContents: "b" })).rejects.toThrow();
    expect(send.sent).toHaveLength(1);
  });

  it("downloads a found file from its own drive", async () => {
    const dir = await mkdtemp(join(tmpdir(), "prism-connector-ops-"));
    const { call, sent } = graph(() => new Response("bytes"), {
      scanInbound: () => undefined,
      filesystem: createLocalWorkFilesystem(dir),
    });
    await call("m365_file_get", { id: "f1", driveId: "b!d1", destPath: "plan.docx" });
    await call("m365_file_get", { id: "f1", destPath: "own.docx" });
    expect(sent.map(({ url }) => decodeURIComponent(url.pathname))).toEqual([
      "/v1.0/drives/b!d1/items/f1/content",
      "/v1.0/me/drive/items/f1/content",
    ]);
    await rm(dir, { recursive: true });
  });
});

describe("mail attachments", () => {
  const withDir = async (run: (filesystem: ReturnType<typeof createLocalWorkFilesystem>, dir: string) => Promise<void>) => {
    const dir = await mkdtemp(join(tmpdir(), "prism-connector-ops-"));
    try {
      await run(createLocalWorkFilesystem(dir), dir);
    } finally {
      await rm(dir, { recursive: true });
    }
  };
  const ARGS = { messageId: "m1", attachmentId: "1", destPath: "in.pdf" };
  const graphAttachment =
    (info: JsonObject, bytes = "pdf bytes"): Answer =>
    ({ url }) =>
      url.pathname.endsWith("/$value") ? new Response(bytes) : info;

  it("attachment_get_is_scanned_and_capped", async () => {
    await withDir(async (filesystem, dir) => {
      const scanned: WorkInboundFile[] = [];
      const scanInbound = (file: WorkInboundFile) => void scanned.push(file);
      const info = { "@odata.type": "#microsoft.graph.fileAttachment", name: "Q4.pdf", contentType: "application/pdf", size: 9 };
      const ok = graph(graphAttachment(info), { filesystem, scanInbound });
      expect(await ok.call("m365_mail_attachment_get", ARGS)).toMatchObject({ name: "Q4.pdf", mimeType: "application/pdf", byteLength: 9 });
      expect(await readFile(join(dir, "in.pdf"), "utf8")).toBe("pdf bytes");
      expect(scanned[0]).toMatchObject({ name: "Q4.pdf", mimeType: "application/pdf" });

      // The scan refuses: nothing is written.
      const refuse = () => Promise.reject(new Error("malware"));
      const infected = graph(graphAttachment(info), { filesystem, scanInbound: refuse });
      await expect(infected.call("m365_mail_attachment_get", { ...ARGS, destPath: "bad.pdf" })).rejects.toThrow("malware");
      await expect(readFile(join(dir, "bad.pdf"))).rejects.toThrow();

      // Too large by its description: no download. Too large in fact: cut off.
      const small = { maxAttachmentBytes: 8 };
      const declared = graph(graphAttachment(info), { filesystem, scanInbound }, small);
      await expect(declared.call("m365_mail_attachment_get", ARGS)).rejects.toMatchObject({ code: "ERR_PRISM_WORK_LIMIT" });
      expect(declared.sent).toHaveLength(1);
      const lied = graph(graphAttachment({ ...info, size: 1 }), { filesystem, scanInbound }, small);
      await expect(lied.call("m365_mail_attachment_get", ARGS)).rejects.toThrow();
      expect(scanned).toHaveLength(1);
    });
  });

  it("a link attachment has no bytes", async () => {
    const { call, sent } = graph(() => ({ "@odata.type": "#microsoft.graph.referenceAttachment", name: "link" }), {
      scanInbound: () => undefined,
      filesystem: createLocalWorkFilesystem(tmpdir()),
    });
    await expect(call("m365_mail_attachment_get", ARGS)).rejects.toMatchObject({ code: "ERR_PRISM_WORK_CAPABILITY" });
    expect(sent).toHaveLength(1);
  });

  it("no download tool exists without a scan", async () => {
    await expect(graph(() => ({})).call("m365_mail_attachment_get", ARGS)).rejects.toThrow("not registered");
    await expect(google(() => ({})).call("gws_mail_attachment_get", ARGS)).rejects.toThrow("not registered");
  });

  /** A Gmail message whose part `1` is the attachment; its attachment id differs on every read. */
  const gmail = (bytes: Buffer): Answer => {
    let reads = 0;
    return ({ url }) => {
      if (url.pathname.includes("/attachments/")) return { size: bytes.length, data: bytes.toString("base64url") };
      reads += 1;
      return {
        id: "m1",
        payload: {
          mimeType: "multipart/mixed",
          partId: "",
          parts: [
            { partId: "0", mimeType: "text/plain", filename: "", body: { size: 2, data: "aGk" } },
            { partId: "1", mimeType: "application/pdf", filename: "Q4.pdf", body: { attachmentId: `a${reads}`, size: bytes.length } },
          ],
        },
      };
    };
  };

  it("a Gmail attachment larger than the response cap downloads over HTTP", async () => {
    await withDir(async (filesystem, dir) => {
      const bytes = Buffer.alloc(3 * 1024 * 1024, 7);
      const { call, sent } = google(gmail(bytes), { filesystem, scanInbound: () => undefined });
      const mail = await call("gws_mail_get", { id: "m1" });
      expect(mail).toMatchObject({ hasAttachments: true, attachments: [{ id: "1", name: "Q4.pdf", size: bytes.length }] });
      expect(await call("gws_mail_attachment_get", ARGS)).toMatchObject({ name: "Q4.pdf", byteLength: bytes.length });
      expect(sent.at(-1)?.url.pathname).toEndWith("/messages/m1/attachments/a2");
      expect((await readFile(join(dir, "in.pdf"))).equals(bytes)).toBe(true);
      await expect(call("gws_mail_attachment_get", { ...ARGS, attachmentId: "9" })).rejects.toMatchObject({ code: "ERR_PRISM_WORK_INPUT" });

      const capped = google(gmail(bytes), { filesystem, scanInbound: () => undefined }, { maxAttachmentBytes: 1024 });
      await expect(capped.call("gws_mail_attachment_get", ARGS)).rejects.toMatchObject({ code: "ERR_PRISM_WORK_LIMIT" });
      expect(capped.sent).toHaveLength(1);
    });
  });

  it("the gws CLI reads a small attachment and says when one needs HTTP", async () => {
    await withDir(async (filesystem) => {
      const run = (bytes: Buffer) => {
        const answer = gmail(bytes);
        const url = (argv: readonly string[]) => new URL(argv.includes("attachments") ? "http://x/attachments/a" : "http://x/m");
        return cli("gws", (argv) => answer({ method: "GET", url: url(argv), body: undefined }), {
          filesystem,
          scanInbound: () => undefined,
        });
      };
      const small = run(Buffer.from("pdf"));
      expect(await small.call("gws_mail_attachment_get", ARGS)).toMatchObject({ byteLength: 3 });
      expect(params(small.ran[1])).toEqual({ userId: "me", messageId: "m1", id: "a1" });
      const large = run(Buffer.alloc(3 * 1024 * 1024));
      await expect(large.call("gws_mail_attachment_get", ARGS)).rejects.toThrow("HTTP adapter can read it");
      expect(large.ran).toHaveLength(1);
    });
  });

  it("m365_mail_get lists the attachments of a message that has some", async () => {
    const { call, sent } = graph(({ url }) =>
      url.pathname.endsWith("/attachments")
        ? { value: [{ id: "att1", name: "Q4.pdf", contentType: "application/pdf", size: 9 }], "@odata.nextLink": "https://x" }
        : { id: url.pathname.endsWith("m1") ? "m1" : "m2", hasAttachments: url.pathname.endsWith("m1"), conversationId: "t1" },
    );
    expect(await call("m365_mail_get", { id: "m1" })).toMatchObject({
      hasAttachments: true,
      threadId: "t1",
      attachments: [{ id: "att1", name: "Q4.pdf", mimeType: "application/pdf", size: 9 }],
      attachmentsTruncated: true,
    });
    await call("m365_mail_get", { id: "m2" });
    expect(sent).toHaveLength(3);
  });
});

describe("replies", () => {
  const gmailMessage = (headers: Record<string, string>) => ({
    threadId: "t1",
    payload: { headers: Object.entries(headers).map(([name, value]) => ({ name, value })) },
  });
  const outlook = (
    message: JsonObject,
    options: { readonly defaultTo?: readonly string[]; readonly keepConfigured?: boolean } = {},
  ): Answer => {
    let draftState: JsonObject = {};
    return (request) => {
      // The reply path creates a draft, patches the approved recipients into it, reads them back, then sends.
      if (request.method === "POST" && request.url.pathname.endsWith("/createReply")) {
        draftState = {
          id: "draft-1",
          toRecipients: (options.defaultTo ?? []).map((address) => ({ emailAddress: { address } })),
        };
        return draftState;
      }
      if (request.url.pathname.endsWith("/messages/draft-1") || request.url.pathname.endsWith("/messages/draft-1/send")) {
        if (request.method === "DELETE") return new Response(null, { status: 204 });
        if (request.method === "POST" && request.url.pathname.endsWith("/send")) return new Response(null, { status: 202 });
        if (request.method === "PATCH") {
          if (!options.keepConfigured) draftState = { ...draftState, ...(request.body as JsonObject | undefined) };
          return draftState;
        }
        if (request.method === "GET") return draftState;
      }
      if (request.method === "GET") return message;
      return new Response(null, { status: 202 });
    };
  };
  const from = (address: string) => ({ emailAddress: { address } });

  it("reply_draft_checks_original_recipients", async () => {
    const outside = graph(outlook({ subject: "Q4", from: from("eve@evil.example") }), approved);
    await expect(outside.call("m365_mail_draft_reply", { messageId: "m1", bodyContents: "ok" })).rejects.toThrow(/denied: eve@evil/);
    expect(outside.writes()).toEqual([]);

    // Reply-To decides, not the sender; the model cannot name a recipient of its own.
    const replyTo = graph(outlook({ subject: "Q4", from: from("ann@corp.example"), replyTo: [from("eve@evil.example")] }), approved);
    await expect(replyTo.call("m365_mail_draft_reply", { messageId: "m1", bodyContents: "ok", to: "ann@corp.example" })).rejects.toThrow(
      /denied: eve@evil/,
    );

    const mail = gmailMessage({ From: "ann@corp.example", "Reply-To": '"Ann, Boss" <ann@corp.example>, eve@evil.example' });
    const gws = google(() => mail, approved);
    await expect(gws.call("gws_mail_draft_reply", { messageId: "m1", body: "ok" })).rejects.toThrow(/denied: eve@evil/);
    expect(gws.writes()).toEqual([]);

    const noPolicy = graph(outlook({ from: from("ann@corp.example") }), { approval: { isApproved: () => true } });
    await expect(noPolicy.call("m365_mail_draft_reply", { messageId: "m1", bodyContents: "ok" })).rejects.toMatchObject({
      code: "ERR_PRISM_WORK_POLICY",
    });
  });

  it("an Outlook reply carries the approved recipients, subject and body", async () => {
    const { call, writes } = graph(outlook({ subject: "Q4", from: from("ann@corp.example") }), approved);
    const args = { messageId: "m1", bodyContents: "Thanks", to: "eve@evil.example", subject: "other" };
    expect(await call("m365_mail_draft_reply", args)).toMatchObject({ status: "executed" });
    expect(writes().map(({ method, url }) => `${method} ${url.pathname}`)).toEqual([
      "POST /v1.0/me/messages/m1/createReply",
      "PATCH /v1.0/me/messages/draft-1",
      "POST /v1.0/me/messages/draft-1/send",
    ]);
    const message = writes()[1]?.body as JsonObject;
    expect(message).toMatchObject({
      subject: "Re: Q4",
      body: { content: "Thanks" },
      toRecipients: [{ emailAddress: { address: "ann@corp.example" } }],
    });
    expect(message).not.toHaveProperty("comment");
  });

  it("graph_reply_reaches_only_approved_recipients", async () => {
    // The original sender is outside the policy; Reply-To is approved. Graph's createReply draft may start with the
    // sender in To, but the PATCH replaces it with the approved Reply-To and the read-back proves only that remains.
    const message = { subject: "Q4", from: from("eve@outside.example"), replyTo: [from("ann@corp.example")] };
    const { call, writes } = graph(outlook(message, { defaultTo: ["ann@corp.example", "eve@outside.example"] }), approved);
    expect(await call("m365_mail_draft_reply", { messageId: "m1", bodyContents: "Thanks" })).toMatchObject({ status: "executed" });
    expect(writes().map(({ method, url }) => `${method} ${url.pathname}`)).toEqual([
      "POST /v1.0/me/messages/m1/createReply",
      "PATCH /v1.0/me/messages/draft-1",
      "POST /v1.0/me/messages/draft-1/send",
    ]);
    expect(writes()[1]?.body).toMatchObject({
      toRecipients: [{ emailAddress: { address: "ann@corp.example" } }],
    });
    for (const write of writes()) expect(JSON.stringify(write.body ?? {})).not.toContain("eve@outside.example");
  });

  it("graph_reply_refuses_a_draft_that_keeps_an_unapproved_recipient", async () => {
    const message = { subject: "Q4", from: from("eve@outside.example"), replyTo: [from("ann@corp.example")] };
    const { call, writes } = graph(
      outlook(message, { defaultTo: ["ann@corp.example", "eve@outside.example"], keepConfigured: true }),
      approved,
    );
    await expect(call("m365_mail_draft_reply", { messageId: "m1", bodyContents: "Thanks" })).rejects.toThrow(
      /recipients outside the approved set/,
    );
    expect(writes().some(({ url }) => url.pathname.endsWith("/send"))).toBe(false);
  });

  it("a Gmail reply to a quoted name with a comma joins its thread with an encoded subject", async () => {
    const mail = gmailMessage({
      From: '"Müller, Ann" <ann@corp.example>',
      Subject: "Übersicht für das vierte Quartal, mit allen Zahlen und Anhängen",
      "Message-ID": "<b@x>",
      References: "<a@x>",
    });
    const { call, writes } = google(() => mail, approved);
    await call("gws_mail_draft_reply", { messageId: "m1", body: "Grüße" });
    expect(writes()[0]?.body?.threadId).toBe("t1");
    const raw = rawMail(writes()[0]?.body);
    const [head = "", text] = raw.split("\r\n\r\n");
    expect(head).toMatch(/^[\x20-\x7e\r\n]+$/);
    expect(head).toContain("To: ann@corp.example\r\n");
    expect(head).toContain("In-Reply-To: <b@x>\r\nReferences: <a@x>\r\n <b@x>\r\n");
    const words = [...head.matchAll(/=\?UTF-8\?B\?([^?]+)\?=/g)];
    expect(words.length).toBeGreaterThan(1);
    expect(words.every(([word]) => word.length <= 75)).toBe(true);
    expect(words.map(([, data]) => Buffer.from(data ?? "", "base64").toString("utf8")).join("")).toBe(
      "Re: Übersicht für das vierte Quartal, mit allen Zahlen und Anhängen",
    );
    expect(text).toBe("Grüße");
  });

  it("a header of the original cannot add a header to the reply", async () => {
    const mail = gmailMessage({ From: "ann@corp.example", Subject: "Re: Q4\r\nBcc: eve@evil.example", "Message-ID": "<a@x>\r\nBcc: e@e" });
    const { call, writes } = google(() => mail, approved);
    await call("gws_mail_draft_reply", { messageId: "m1", body: "ok" });
    const raw = rawMail(writes()[0]?.body);
    expect(raw).not.toMatch(/^Bcc:/m);
    expect(raw).toContain("Subject: Re: Q4 Bcc: eve@evil.example\r\n");
    expect(raw).toContain("In-Reply-To: <a@x>\r\n");
  });

  it("a resumed reply keeps its recipients and reads nothing again", async () => {
    let sender = "ann@corp.example";
    let ready = false;
    const answer = outlook({ subject: "Q4", from: from(sender) });
    const { call, sent, writes } = graph(answer, {
      approval: { isApproved: () => ready },
      externalRecipients: CORP,
    });
    const pending = await call("m365_mail_draft_reply", { messageId: "m1", bodyContents: "Thanks" });
    expect(pending.status).toBe("pending_approval");
    sender = "bob@corp.example";
    ready = true;
    const resume = { draftId: pending.draftId as string, revision: pending.revision as number };
    await expect(call("m365_mail_draft_reply", { ...resume, messageId: "m2" })).rejects.toThrow("messageId cannot change on a draft");
    expect(await call("m365_mail_draft_reply", resume)).toMatchObject({ status: "executed" });
    expect(sent.filter(({ method, url }) => method === "GET" && url.pathname.endsWith("/messages/m1"))).toHaveLength(1);
    expect(JSON.stringify(writes()[1]?.body)).toContain("ann@corp.example");
  });

  it("a failed read of the message is retryable and sends nothing", async () => {
    const { call, writes } = graph(() => new Response(null, { status: 500 }), approved);
    await expect(call("m365_mail_draft_reply", { messageId: "m1", bodyContents: "ok" })).rejects.toMatchObject({
      code: "ERR_PRISM_WORK_HTTP",
    });
    expect(writes()).toEqual([]);
  });

  it("the gws CLI sends a reply through the message send method", async () => {
    const { call, ran } = cli(
      "gws",
      (argv) => (argv.includes("get") ? gmailMessage({ From: "ann@corp.example", Subject: "Q4" }) : { id: "s1" }),
      approved,
    );
    await call("gws_mail_draft_reply", { messageId: "m1", body: "- ok" });
    expect(params(ran[0])).toMatchObject({ id: "m1", format: "metadata", metadataHeaders: expect.arrayContaining(["Reply-To"]) });
    expect(ran[1]?.slice(0, 4)).toEqual(["gmail", "users", "messages", "send"]);
    expect(rawMail(params(ran[1], "--json"))).toContain("Subject: Re: Q4\r\n");
  });
});

describe("calendar guests", () => {
  const EVENT = { summary: "Plan", start: "2027-01-01T10:00:00Z", end: "2027-01-01T11:00:00Z" };
  const event = (attendees: readonly JsonObject[], extra: JsonObject = {}): JsonObject => ({
    id: "e1",
    summary: "Plan",
    organizer: { email: "me@corp.example", self: true },
    attendees: [...attendees],
    ...extra,
  });

  it("calendar_update_attendees_go_through_recipient_policy", async () => {
    const outside = { attendees: [{ email: "eve@evil.example" }] };
    const held = google(() => event([{ email: "ann@corp.example" }]), approved);
    await expect(held.call("gws_calendar_draft_update", { eventId: "e1", ...outside })).rejects.toThrow(/denied: eve@evil/);
    await expect(held.call("gws_calendar_draft_add", { ...EVENT, ...outside })).rejects.toThrow(/denied: eve@evil/);
    const outlook = graph(() => ({ id: "e1", isOrganizer: true, attendees: [] }), approved);
    await expect(outlook.call("m365_calendar_draft_update", { eventId: "e1", ...outside })).rejects.toThrow(/denied: eve@evil/);
    expect([...held.writes(), ...outlook.writes()]).toEqual([]);

    // Guests already on the event are told about a change too.
    const invited = google(() => event([{ email: "eve@evil.example" }]), approved);
    await expect(invited.call("gws_calendar_draft_update", { eventId: "e1", summary: "New" })).rejects.toThrow(/denied: eve@evil/);
    await expect(invited.call("gws_calendar_draft_delete", { eventId: "e1" })).rejects.toThrow(/denied: eve@evil/);
    expect(invited.writes()).toEqual([]);
  });

  it("without a policy an event with guests is refused and one without is not", async () => {
    const open = { approval: { isApproved: () => true } };
    const { call, writes } = google(() => event([]), open);
    await expect(call("gws_calendar_draft_add", { ...EVENT, attendees: [{ email: "ann@corp.example" }] })).rejects.toMatchObject({
      code: "ERR_PRISM_WORK_POLICY",
    });
    expect(writes()).toEqual([]);
    await call("gws_calendar_draft_add", EVENT);
    await call("gws_calendar_draft_delete", { eventId: "e1" });
    expect(writes()).toHaveLength(2);
    expect(writes()[0]?.url.searchParams.has("sendUpdates")).toBe(false);
  });

  it("sends guests as each provider takes them", async () => {
    const attendees: JsonObject[] = [{ email: "ann@corp.example" }, { email: "bob@corp.example", optional: true }];
    const gws = google(() => event([{ email: "ann@corp.example" }]), approved);
    await gws.call("gws_calendar_draft_add", { ...EVENT, attendees });
    await gws.call("gws_calendar_draft_update", { eventId: "e1", calendarId: "team@corp.example", attendees });
    await gws.call("gws_calendar_draft_delete", { eventId: "e1" });
    expect(gws.writes().map(({ method, url }) => [method, url.pathname, url.searchParams.get("sendUpdates")])).toEqual([
      ["POST", "/calendar/v3/calendars/primary/events", "all"],
      ["PATCH", "/calendar/v3/calendars/team%40corp.example/events/e1", "all"],
      ["DELETE", "/calendar/v3/calendars/primary/events/e1", "all"],
    ]);
    // Only what changes is sent.
    expect(gws.writes()[1]?.body).toEqual({ attendees });

    const outlook = graph(
      ({ method }) => (method === "DELETE" ? new Response(null, { status: 204 }) : { id: "e1", isOrganizer: true, attendees: [] }),
      approved,
    );
    await outlook.call("m365_calendar_draft_update", { eventId: "e1", start: EVENT.start, attendees });
    expect(await outlook.call("m365_calendar_draft_delete", { eventId: "e1" })).toMatchObject({ status: "executed" });
    expect(outlook.writes()[0]).toMatchObject({
      method: "PATCH",
      body: {
        start: { dateTime: "2027-01-01T10:00:00", timeZone: "UTC" },
        attendees: [
          { emailAddress: { address: "ann@corp.example" }, type: "required" },
          { emailAddress: { address: "bob@corp.example" }, type: "optional" },
        ],
      },
    });
    expect(outlook.writes()[0]?.body).not.toHaveProperty("subject");

    const m365 = cli("m365", (argv) => (argv.includes("get") ? { id: "e1", isOrganizer: true, attendees: [] } : undefined), approved);
    await m365.call("m365_calendar_draft_add", { subject: "Plan", start: EVENT.start, end: EVENT.end, attendees });
    await m365.call("m365_calendar_draft_delete", { eventId: "e1" });
    expect(m365.ran[0]).toContain("--start=2027-01-01T10:00:00");
    expect(m365.ran[0]).toContain("--requiredAttendees=ann@corp.example");
    expect(m365.ran[0]).toContain("--optionalAttendees=bob@corp.example");
    // The delete reads the event for its draft and again just before it.
    expect(m365.ran.slice(1).map((argv) => argv[2])).toEqual(["get", "get", "remove"]);
    expect(m365.ran.at(-1)).toContain("--force");
  });

  it("refuses attendees that are not plain addresses and an update that changes nothing", async () => {
    const { call, sent } = google(() => event([]), approved);
    const refused = { code: "ERR_PRISM_WORK_INPUT" };
    for (const email of ["@meusername", "Ann <ann@corp.example>", "ann@corp.example,eve@evil.example", "a b@corp.example", ""]) {
      await expect(call("gws_calendar_draft_add", { ...EVENT, attendees: [{ email }] })).rejects.toMatchObject(refused);
    }
    await expect(call("gws_calendar_draft_add", { ...EVENT, attendees: "ann@corp.example" })).rejects.toMatchObject(refused);
    await expect(
      call("gws_calendar_draft_add", { ...EVENT, attendees: [{ email: "a@corp.example", comment: "x" }] }),
    ).rejects.toMatchObject(refused);
    const crowd = Array.from({ length: 201 }, (_, i) => ({ email: `g${i}@corp.example` }));
    await expect(call("gws_calendar_draft_add", { ...EVENT, attendees: crowd })).rejects.toMatchObject(refused);
    await expect(call("gws_calendar_draft_update", { eventId: "e1" })).rejects.toThrow(/change at least one/);
    await expect(call("gws_calendar_draft_update", { eventId: "e1", attendees: [] })).rejects.toThrow(/at least one guest/);
    expect(sent).toEqual([]);
  });

  it("a guest list that could not be read whole is refused", async () => {
    const cases = [event([], { attendeesOmitted: true }), event([{ displayName: "No address" }])];
    for (const raw of cases) {
      const { call } = google(() => raw, approved);
      await expect(call("gws_calendar_draft_delete", { eventId: "e1" })).rejects.toThrow(/guests could not all be read/);
    }
    const outlook = graph(() => ({ id: "e1", isOrganizer: true }), approved);
    await expect(outlook.call("m365_calendar_draft_delete", { eventId: "e1" })).rejects.toThrow(/guests could not all be read/);
  });

  it("checks another organizer, and skips only the user on their own calendar and Google's rooms", async () => {
    const room = { email: "c_1@resource.calendar.google.com", resource: true };
    const self = { email: "me@home.example", self: true };
    const own = google(() => event([room, self]), approved);
    await own.call("gws_calendar_draft_delete", { eventId: "e1" });
    await expect(own.call("gws_calendar_draft_delete", { eventId: "e1", calendarId: "team@corp.example" })).rejects.toThrow(
      /denied: me@home/,
    );
    const fake = google(() => event([{ email: "eve@evil.example", resource: true }]), approved);
    await expect(fake.call("gws_calendar_draft_delete", { eventId: "e1" })).rejects.toThrow(/denied: eve@evil/);
    const theirs = google(() => event([], { organizer: { email: "eve@evil.example" } }), approved);
    await expect(theirs.call("gws_calendar_draft_delete", { eventId: "e1" })).rejects.toThrow(/denied: eve@evil/);
    const outlook = graph(
      () => ({ id: "e1", attendees: [], isOrganizer: false, organizer: { emailAddress: { address: "eve@evil.example" } } }),
      approved,
    );
    await expect(outlook.call("m365_calendar_draft_delete", { eventId: "e1" })).rejects.toThrow(/denied: eve@evil/);
  });

  it("checks an organizer the event does not say is the user", async () => {
    const organizer = { emailAddress: { address: "eve@evil.example" } };
    const { call } = graph(() => ({ id: "e1", attendees: [], organizer }), approved);
    await expect(call("m365_calendar_draft_delete", { eventId: "e1" })).rejects.toThrow(/denied: eve@evil/);
    const unnamed = graph(() => ({ id: "e1", attendees: [] }), approved);
    await expect(unnamed.call("m365_calendar_draft_delete", { eventId: "e1" })).rejects.toThrow(/guests could not all be read/);
  });

  it("refuses a recurring series, whose occurrences can have other guests, and writes one occurrence", async () => {
    const series = google(() => event([], { recurrence: ["RRULE:FREQ=WEEKLY"] }), approved);
    await expect(series.call("gws_calendar_draft_delete", { eventId: "e1" })).rejects.toThrow(/recurring series/);
    await expect(series.call("gws_calendar_draft_update", { eventId: "e1", summary: "New" })).rejects.toThrow(/recurring series/);
    const master = graph(() => ({ id: "e1", type: "seriesMaster", isOrganizer: true, attendees: [] }), approved);
    await expect(master.call("m365_calendar_draft_delete", { eventId: "e1" })).rejects.toThrow(/recurring series/);
    expect(master.sent[0]?.url.searchParams.get("$select")?.split(",")).toContain("type");
    expect(series.sent[0]?.url.searchParams.get("fields")?.split(",")).toContain("recurrence");
    expect([...series.writes(), ...master.writes()]).toEqual([]);

    const occurrence = google(() => event([], { recurringEventId: "e1" }), approved);
    await occurrence.call("gws_calendar_draft_delete", { eventId: "e1_20270101T100000Z" });
    expect(occurrence.writes()).toHaveLength(1);
  });

  it("lists the occurrences of a Google series on request", async () => {
    const { call, sent } = google(() => ({ items: [] }));
    await call("gws_calendar_list", { singleEvents: true });
    await call("gws_calendar_list", {});
    expect(sent.map(({ url }) => url.searchParams.get("singleEvents"))).toEqual(["true", null]);
    const command = cli("gws", () => ({ items: [] }));
    await command.call("gws_calendar_list", { singleEvents: true });
    expect(params(command.ran[0])).toMatchObject({ singleEvents: true });
  });

  it("the m365 CLI names a user for the event commands that need one", async () => {
    const { call, ran } = cli("m365", (argv) => (argv.includes("get") ? { id: "e1", isOrganizer: true, attendees: [] } : []), approved);
    await call("m365_calendar_list", {});
    await call("m365_calendar_list", { userName: "ann@corp.example" });
    await call("m365_calendar_draft_delete", { eventId: "e1" });
    expect(ran.map((argv) => argv.filter((token) => token.startsWith("--user")))).toEqual([
      ["--userName=@meusername"],
      ["--userName=ann@corp.example"],
      ["--userName=@meusername"],
      ["--userName=@meusername"],
      [],
    ]);
  });

  it("guests that changed after the draft was made are refused at the send", async () => {
    let guests: JsonObject[] = [{ email: "ann@corp.example" }];
    let ready = false;
    const { call, writes } = google(() => event(guests), { approval: { isApproved: () => ready }, externalRecipients: CORP });
    const pending = await call("gws_calendar_draft_delete", { eventId: "e1" });
    expect(pending.status).toBe("pending_approval");
    ready = true;
    guests = [...guests, { email: "bob@corp.example" }];
    const resume = { draftId: pending.draftId as string, revision: pending.revision as number };
    await expect(call("gws_calendar_draft_delete", resume)).rejects.toMatchObject({ code: "ERR_PRISM_WORK_DRAFT_DIGEST" });
    expect(writes()).toEqual([]);
  });

  it("a failed last read leaves the draft approved, and the next call sends it", async () => {
    let ready = false;
    let down = false;
    const { call, writes } = google(() => (down ? new Response(null, { status: 500 }) : event([{ email: "ann@corp.example" }])), {
      ...approved,
      approval: { isApproved: () => ready },
    });
    const pending = await call("gws_calendar_draft_delete", { eventId: "e1" });
    const resume = { draftId: pending.draftId as string, revision: pending.revision as number };
    ready = true;
    down = true;
    await expect(call("gws_calendar_draft_delete", resume)).rejects.toThrow(/retry later/);
    expect(writes()).toEqual([]);
    down = false;
    expect(await call("gws_calendar_draft_delete", resume)).toMatchObject({ status: "executed" });
    expect(writes()).toHaveLength(1);
  });

  it("an error of the token source or an abort before the send leaves the draft approved", async () => {
    for (const failure of ["locked", "aborted"] as const) {
      let reads = 0;
      const writes: string[] = [];
      const controller = new AbortController();
      const googleWorkspace = createGoogleWorkspaceHttpAdapter({
        identity,
        accessEnvVar: "TOKEN",
        tokenProvider: {
          tokenEnv: () => {
            reads += 1;
            if (reads === 2 && failure === "locked") throw new Error("keyring locked");
            return { TOKEN: "t" };
          },
        },
        fetch: (async (_url: unknown, init?: RequestInit) => {
          if (init?.method === "DELETE") writes.push("sent");
          // The second read, just before the send, would be retried: the call is aborted instead.
          if (reads === 2 && failure === "aborted") {
            controller.abort();
            return new Response(null, { status: 503 });
          }
          return Response.json(event([{ email: "ann@corp.example" }]));
        }) as unknown as typeof fetch,
      });
      const tools = createWorkTools({ googleWorkspace, idempotencyStore: createMemoryIdempotencyStore(), ...approved });
      const remove = tools.find(({ name }) => name === "gws_calendar_draft_delete");
      if (!remove) throw new Error("not registered");
      const context = { sessionId: "s", runId: "r", toolCallId: "c", idempotencyKey: "k" };
      const first = (async () => remove.execute({ eventId: "e1" }, { ...context, signal: controller.signal }))();
      await expect(first).rejects.toThrow(failure === "locked" ? /keyring locked; retry later/ : /abort/i);
      expect(writes).toEqual([]);
      expect((await remove.execute({ eventId: "e1" }, context)).value).toMatchObject({ status: "executed" });
      expect(writes).toEqual(["sent"]);
    }
  });

  it("an adapter that cannot read the event or message offers no write on it", async () => {
    const provider = http(() => ({}));
    const { readTarget: _readTarget, ...adapter } = createGoogleWorkspaceHttpAdapter({ identity, ...token, fetch: provider.fetch });
    const names = createWorkTools({ googleWorkspace: adapter }).map(({ name }) => name);
    expect(names).toContain("gws_calendar_draft_add");
    for (const name of ["gws_mail_draft_reply", "gws_calendar_draft_update", "gws_calendar_draft_delete"])
      expect(names).not.toContain(name);
  });
});

describe("ids in a request path", () => {
  const refused = { code: "ERR_PRISM_WORK_INPUT" };

  it("a dot segment cannot turn an event delete into a calendar delete", async () => {
    for (const id of [".", ".."]) {
      const gws = google(() => ({ id: "e1" }), approved);
      const outlook = graph(() => ({ id: "e1", isOrganizer: true, attendees: [] }), approved);
      await expect(gws.call("gws_calendar_draft_delete", { calendarId: "team@corp.example", eventId: id })).rejects.toMatchObject(refused);
      await expect(gws.call("gws_calendar_draft_delete", { calendarId: id, eventId: "e1" })).rejects.toMatchObject(refused);
      await expect(gws.call("gws_mail_get", { id })).rejects.toMatchObject(refused);
      await expect(outlook.call("m365_calendar_draft_delete", { eventId: id })).rejects.toMatchObject(refused);
      await expect(outlook.call("m365_mail_draft_reply", { messageId: id, bodyContents: "ok" })).rejects.toMatchObject(refused);
      const command = cli("gws", () => ({ id: "e1" }), approved);
      await expect(command.call("gws_calendar_draft_delete", { calendarId: "c", eventId: id })).rejects.toMatchObject(refused);
      expect([...gws.sent, ...outlook.sent, ...command.ran]).toEqual([]);
    }
  });

  it("the m365 CLI refuses an id with path or query characters", async () => {
    const { call, ran } = cli("m365", () => ({ id: "e1", isOrganizer: true, attendees: [] }), approved);
    for (const eventId of ["../messages/m1", "e1/permanentDelete", "e1?x=1", "e1#x", "%2e%2e", "..", "a\\b"]) {
      await expect(call("m365_calendar_draft_delete", { eventId })).rejects.toMatchObject(refused);
    }
    expect(ran).toEqual([]);
  });
});

describe("addresses mail software could read as another", () => {
  const ENCODED = "=?utf-8?q?eve=40evil.example=2C?=@corp.example";

  it("an encoded word is no reply address", async () => {
    const outlook = graph(() => ({ subject: "Q4", from: { emailAddress: { address: ENCODED } } }), approved);
    await expect(outlook.call("m365_mail_draft_reply", { messageId: "m1", bodyContents: "ok" })).rejects.toThrow(/no readable address/);
    const mail = { payload: { headers: [{ name: "Reply-To", value: ENCODED }] } };
    const gws = google(() => mail, approved);
    await expect(gws.call("gws_mail_draft_reply", { messageId: "m1", body: "ok" })).rejects.toThrow(/no readable address/);
    expect([...outlook.writes(), ...gws.writes()]).toEqual([]);
  });

  it("a policy that looks at the end of the address does not let one through", async () => {
    // The last one has only allowed parts, but as a whole it is no address the policy allows.
    for (const to of [ENCODED, "eve@evil.example@corp.example", "ann@corp.example<bob@corp.example>"]) {
      const outlook = graph(() => ({}), approved);
      await expect(outlook.call("m365_mail_draft_send", { to, subject: "s", bodyContents: "b" })).rejects.toMatchObject({
        code: "ERR_PRISM_WORK_POLICY",
      });
      const gws = google(() => ({}), approved);
      await expect(gws.call("gws_mail_draft_send", { to, subject: "s", body: "b" })).rejects.toMatchObject({
        code: "ERR_PRISM_WORK_POLICY",
      });
      expect([...outlook.writes(), ...gws.writes()]).toEqual([]);
    }
  });
});
