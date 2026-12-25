import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import type { JsonObject, ToolDefinition, ToolExecutionContext } from "@arnilo/prism";
import { encodeCursor } from "../cursor.js";
import { type AgentIdentity } from "../identity.js";
import {
  createGoogleWorkspaceCliAdapter,
  createGoogleWorkspaceHttpAdapter,
  createMemoryIdempotencyStore,
  createMicrosoft365HttpAdapter,
  createWorkTools,
  type GoogleWorkspaceOp,
  type Microsoft365Op,
  type WorkCliExecResult,
  type WorkLimits,
  type WorkPage,
} from "../index.js";
import { WORK_MUTATING_TOOL_NAMES } from "../tools.js";

// Plan 265 Task 6: list tools page and say when they were cut; every write tool resumes a draft.

const identity: AgentIdentity = {
  tenantId: "tenant-1",
  userId: "user-1",
  principal: { kind: "user", id: "user-1" },
  scopes: ["Mail.Read"],
  issuedAt: new Date().toISOString(),
  verified: true,
};
const tokenProvider = { tokenEnv: () => ({ ACCESS: "test-token" }) };

function ctx(key = "page"): ToolExecutionContext {
  return { sessionId: "s1", runId: "r1", toolCallId: key, idempotencyKey: `prism:tool-effect:v1:${key}` };
}

function urlOf(input: RequestInfo | URL): URL {
  return new URL(input instanceof URL ? input.href : typeof input === "string" ? input : input.url);
}

function tool(tools: readonly ToolDefinition[], name: string): ToolDefinition {
  const found = tools.find((candidate) => candidate.name === name);
  assert.ok(found, `tool ${name} is not registered`);
  return found;
}

async function page(definition: ToolDefinition, args: JsonObject): Promise<WorkPage<{ resourceId?: string }>> {
  return (await definition.execute(args, ctx())).value as WorkPage<{ resourceId?: string }>;
}

const MAIL_PATH = "/v1.0/me/mailFolders/inbox/messages";

function graphMailTools(nextLink: (url: URL) => string | undefined, urls: URL[] = []) {
  const adapter = createMicrosoft365HttpAdapter({
    identity,
    tokenProvider,
    accessEnvVar: "ACCESS",
    allowedOps: ["mail.list", "calendar.list"],
    fetch: async (input) => {
      const url = urlOf(input);
      urls.push(url);
      const skip = Number(url.searchParams.get("$skip") ?? "0");
      const value = Array.from({ length: 50 }, (_, i) => ({ id: `m${skip + i}` }));
      const link = nextLink(url);
      return Response.json({ value, ...(link ? { "@odata.nextLink": link } : {}) });
    },
  });
  return createWorkTools({ microsoft365: adapter });
}

describe("list paging", () => {
  it("graph_list_returns_and_accepts_cursor", async () => {
    const urls: URL[] = [];
    const tools = graphMailTools(
      (url) => (url.searchParams.has("$skip") ? undefined : `https://graph.microsoft.com${MAIL_PATH}?%24top=50&%24skip=50`),
      urls,
    );
    const list = tool(tools, "m365_mail_list");
    const first = await page(list, {});
    assert.equal(first.items.length, 50);
    assert.ok(first.nextCursor, "a page with a next link carries a cursor");
    assert.equal(first.truncated, undefined);
    assert.equal(Buffer.from(first.nextCursor, "base64url").toString("utf8"), "m365_mail_list:n:50");

    const second = await page(list, { cursor: first.nextCursor });
    assert.equal(second.items[0]?.resourceId, "m50");
    assert.equal(second.nextCursor, undefined);
    assert.equal(urls[1]?.origin, "https://graph.microsoft.com");
    assert.equal(urls[1]?.pathname, MAIL_PATH);
    assert.equal(urls[1]?.searchParams.get("$skip"), "50");
  });

  it("carries a $skiptoken as the page token", async () => {
    const urls: URL[] = [];
    const tools = graphMailTools(
      (url) => (url.searchParams.has("$skiptoken") ? undefined : `https://graph.microsoft.com${MAIL_PATH}?$skiptoken=abc%3D`),
      urls,
    );
    const list = tool(tools, "m365_mail_list");
    const first = await page(list, {});
    await page(list, { cursor: first.nextCursor! });
    assert.equal(urls[1]?.searchParams.get("$skiptoken"), "abc=");
  });

  it("cursor_from_other_tool_is_refused", async () => {
    const tools = graphMailTools(() => `https://graph.microsoft.com${MAIL_PATH}?$skip=50`);
    const first = await page(tool(tools, "m365_mail_list"), {});
    await assert.rejects(
      async () => tool(tools, "m365_calendar_list").execute({ cursor: first.nextCursor! }, ctx()),
      (error: Error & { code?: string }) => error.code === "ERR_PRISM_WORK_INPUT",
    );
    for (const cursor of ["not a cursor!", Buffer.from("m365_mail_list:").toString("base64url"), "x".repeat(9_000)]) {
      await assert.rejects(
        async () => tool(tools, "m365_mail_list").execute({ cursor }, ctx()),
        (error: Error & { code?: string }) => error.code === "ERR_PRISM_WORK_INPUT",
      );
    }
    // A well-formed cursor whose token is not a Graph page token.
    await assert.rejects(
      async () => tool(tools, "m365_mail_list").execute({ cursor: encodeCursor("m365_mail_list", "https://evil.example/") }, ctx()),
      (error: Error & { code?: string }) => error.code === "ERR_PRISM_WORK_INPUT",
    );
  });

  it("next_link_on_other_origin_is_refused", async () => {
    for (const link of [
      `https://evil.example${MAIL_PATH}?$skip=50`,
      "https://graph.microsoft.com/v1.0/users/other/messages?$skip=50",
      `https://graph.microsoft.com${MAIL_PATH}?$filter=x`,
    ]) {
      const urls: URL[] = [];
      const result = await page(
        tool(
          graphMailTools(() => link, urls),
          "m365_mail_list",
        ),
        {},
      );
      assert.equal(result.nextCursor, undefined, link);
      assert.equal(result.truncated, true, link);
      assert.equal(urls.length, 1, "the next link is never fetched");
    }
  });

  it("a model-supplied pageToken is dropped", async () => {
    const urls: URL[] = [];
    const tools = graphMailTools(() => undefined, urls);
    await page(tool(tools, "m365_mail_list"), { pageToken: "n:50" });
    assert.equal(urls[0]?.searchParams.has("$skip"), false);
  });

  it("google lists return and accept nextPageToken as a cursor", async () => {
    const urls: URL[] = [];
    const adapter = createGoogleWorkspaceHttpAdapter({
      identity,
      tokenProvider,
      accessEnvVar: "ACCESS",
      allowedOps: ["mail.list"],
      fetch: async (input) => {
        const url = urlOf(input);
        urls.push(url);
        return Response.json(
          url.searchParams.has("pageToken") ? { messages: [{ id: "g2" }] } : { messages: [{ id: "g1" }], nextPageToken: "tok-2" },
        );
      },
    });
    const list = tool(createWorkTools({ googleWorkspace: adapter }), "gws_mail_list");
    const first = await page(list, {});
    assert.ok(first.nextCursor);
    const second = await page(list, { cursor: first.nextCursor });
    assert.equal(second.items[0]?.resourceId, "g2");
    assert.equal(urls[1]?.searchParams.get("pageToken"), "tok-2");
  });

  it("cli_list_cut_by_cap_is_truncated", async () => {
    const lines = [0, 1, 2].map((n) => JSON.stringify({ files: [{ id: `a${n}` }, { id: `b${n}` }] }));
    const cli = (limits: WorkLimits) =>
      createGoogleWorkspaceCliAdapter({
        binary: "/usr/bin/gws",
        identity,
        configDir: "/tmp/prism-gws-test",
        limits,
        runner: {
          async exec(argv: readonly string[]): Promise<WorkCliExecResult> {
            if (argv[0] === "--version") return { exitCode: 0, stdout: "0.22.5\n", stderr: "" };
            return { exitCode: 0, stdout: `${lines.join("\n")}\n`, stderr: "" };
          },
        },
      });
    const byPages = await page(tool(createWorkTools({ googleWorkspace: cli({ maxPaginationPages: 2 }) }), "gws_file_list"), {
      pageAll: "true",
    });
    assert.deepEqual(
      byPages.items.map((item) => item.resourceId),
      ["a0", "b0", "a1", "b1"],
    );
    assert.equal(byPages.truncated, true);

    const byAggregate = await page(tool(createWorkTools({ googleWorkspace: cli({ maxAggregateItems: 3 }) }), "gws_file_list"), {
      pageAll: "true",
    });
    assert.equal(byAggregate.items.length, 3);
    assert.equal(byAggregate.truncated, true);

    const byPage = await page(tool(createWorkTools({ googleWorkspace: cli({ maxItemsPerPage: 1 }) }), "gws_file_list"), {
      pageAll: "true",
    });
    assert.deepEqual(
      byPage.items.map((item) => item.resourceId),
      ["a0", "a1", "a2"],
      "each page is cut to maxItemsPerPage",
    );
    assert.equal(byPage.truncated, true);

    const whole = await page(tool(createWorkTools({ googleWorkspace: cli({}) }), "gws_file_list"), { pageAll: "true" });
    assert.equal(whole.items.length, 6);
    assert.equal(whole.truncated, undefined);
  });
});

const ALL_M365_OPS: readonly Microsoft365Op[] = [
  "mail.send",
  "mail.reply",
  "calendar.add",
  "calendar.update",
  "calendar.delete",
  "file.add",
  "file.copy",
  "file.share",
  "todo.add",
  "todo.complete",
];
const ALL_GWS_OPS: readonly GoogleWorkspaceOp[] = [
  "mail.send",
  "mail.reply",
  "calendar.add",
  "calendar.update",
  "calendar.delete",
  "file.add",
  "file.share",
  "task.add",
  "task.complete",
  "docs.create",
  "docs.update",
  "sheets.create",
  "sheets.update",
  "slides.create",
  "slides.update",
];

function allWriteTools(fetch: typeof globalThis.fetch = async () => Response.json({ id: "r1" }), approved = () => true) {
  const common = { identity, tokenProvider, accessEnvVar: "ACCESS", fetch };
  return createWorkTools({
    microsoft365: createMicrosoft365HttpAdapter({ ...common, allowedOps: ALL_M365_OPS }),
    googleWorkspace: createGoogleWorkspaceHttpAdapter({ ...common, allowedOps: ALL_GWS_OPS }),
    idempotencyStore: createMemoryIdempotencyStore(),
    approval: { isApproved: () => approved() },
    externalRecipients: { allow: () => true },
  });
}

describe("write tools", () => {
  it("every_write_tool_accepts_draft_id_and_revision", () => {
    const tools = allWriteTools();
    for (const name of WORK_MUTATING_TOOL_NAMES) {
      const schema = tool(tools, name).parameters as { properties: Record<string, unknown>; required: string[] };
      assert.deepEqual(schema.properties.draftId, { type: "string" }, name);
      assert.deepEqual(schema.properties.revision, { type: "integer", minimum: 1 }, name);
      assert.deepEqual(schema.required, [], `${name}: a resume passes only draftId`);
    }
  });

  it("no_write_tool_offers_idempotency_key", () => {
    for (const definition of allWriteTools()) {
      const properties = (definition.parameters as { properties: Record<string, unknown> }).properties;
      assert.equal(properties.idempotencyKey, undefined, definition.name);
    }
  });

  it("a write tool that had no draftId resumes its pending draft", async () => {
    let approved = false;
    let posts = 0;
    const tools = allWriteTools(
      async (_input, init) => {
        if (init?.method === "POST") posts += 1;
        return Response.json({ id: "task-1" });
      },
      () => approved,
    );
    const add = tool(tools, "m365_todo_draft_add");
    const pending = (await add.execute({ title: "Call back", listId: "L1" }, ctx("todo-1"))).value as {
      draftId: string;
      revision: number;
      status: string;
    };
    assert.equal(pending.status, "pending_approval");
    assert.equal(posts, 0);
    approved = true;
    const executed = (await add.execute({ draftId: pending.draftId, revision: pending.revision }, ctx("todo-2"))).value as {
      draftId: string;
      status: string;
    };
    assert.equal(executed.status, "executed");
    assert.equal(executed.draftId, pending.draftId);
    assert.equal(posts, 1);
  });

  it("a write call without a draft still needs its required fields", async () => {
    await assert.rejects(
      async () => tool(allWriteTools(), "gws_docs_draft_create").execute({}, ctx("docs-1")),
      (error: Error & { code?: string }) => error.code === "ERR_PRISM_WORK_INPUT",
    );
  });
});
