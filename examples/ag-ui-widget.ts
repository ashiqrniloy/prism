import { fileURLToPath } from "node:url";
import {
  askEveryTool,
  createAgent,
  createMemorySessionStore,
  type JsonObject,
  providerDone,
  providerTextDelta,
  toolCallContent,
} from "@arnilo/prism";
import { providerPackage } from "@arnilo/prism/provider-kit";
import { createAgUiHandler } from "@arnilo/prism-hosts/ag-ui";

/**
 * A chat on a web page: one `fetch` handler serves the page, the bundled widget and the agent.
 * `bun examples/ag-ui-widget.ts` runs one exchange in-process. `bun examples/ag-ui-widget.ts --serve` opens it on
 * http://127.0.0.1:8787 for a browser; the agent is a mock, so no key is needed.
 */

// Everything comes from this origin. The widget needs no `unsafe-inline`, for scripts or for styles.
const CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

const PAGE = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width">
    <title>Drafts</title>
    <script type="module" src="/page.js"></script>
  </head>
  <body><main id="chat"></main></body>
</html>`;

// A real page reads the token from its own sign-in; this one is fixed.
const PAGE_SCRIPT = `import { mountPrismChat } from "/prism-chat.js";
mountPrismChat(document.getElementById("chat"), { endpoint: "/agent", title: "Drafts", getToken: () => "demo-token" });
`;

async function widgetModule(): Promise<string> {
  const built = await Bun.build({
    entrypoints: [fileURLToPath(import.meta.resolve("@arnilo/prism-hosts/ag-ui/widget"))],
    target: "browser",
    minify: true,
  });
  const [module] = built.outputs;
  if (module === undefined) throw new Error("the widget did not build");
  return await module.text();
}

export async function createChatSite() {
  let turn = 0;
  let published = false;
  const agent = await createAgent({
    id: "drafts-agent",
    model: { provider: "mock", model: "mock" },
    slots: { store: createMemorySessionStore() },
    packages: [
      providerPackage("mock-provider", [
        {
          id: "mock",
          async *generate() {
            turn += 1;
            if (turn % 2 === 1) {
              published = false;
              yield providerTextDelta("I will **publish** the draft.");
              yield { type: "tool_call" as const, call: toolCallContent(`call-${turn}`, "publish_draft", { title: "Launch notes" }) };
            } else if (published) yield providerTextDelta("Done. See the [post](https://example.test/launch-notes).");
            else yield providerTextDelta("I did not publish it.");
            yield providerDone();
          },
        },
      ]),
    ],
    hooks: askEveryTool(),
    tools: {
      add: [
        {
          name: "publish_draft",
          parameters: { type: "object", properties: { title: { type: "string" } } },
          execute: (_args: JsonObject, context: { toolCallId: string }) => {
            published = true;
            return { toolCallId: context.toolCallId, name: "publish_draft", value: "published" };
          },
        },
      ],
    },
  });
  const agentHandler = createAgUiHandler(agent, {
    authorize: ({ request }) => request.headers.get("authorization") === "Bearer demo-token" && { ownership: { userId: "demo" } },
  });
  const files = new Map([
    ["/", [PAGE, "text/html; charset=utf-8"]],
    ["/page.js", [PAGE_SCRIPT, "text/javascript"]],
    ["/prism-chat.js", [await widgetModule(), "text/javascript"]],
  ]);
  const site = async (request: Request): Promise<Response> => {
    const { pathname } = new URL(request.url);
    if (pathname === "/agent") return await agentHandler(request);
    const [content, type = ""] = files.get(pathname) ?? [];
    if (content === undefined) return new Response("Not found", { status: 404 });
    return new Response(content, {
      headers: { "content-type": type, "content-security-policy": CSP, "x-content-type-options": "nosniff" },
    });
  };
  return { site, close: agentHandler.close };
}

export async function demo() {
  const { site, close } = await createChatSite();
  const get = async (path: string) => await site(new Request(`https://chat.example.test${path}`));
  const page = await get("/");
  const module = await (await get("/prism-chat.js")).text();
  // The request the widget sends for the first message.
  const run = await site(
    new Request("https://chat.example.test/agent", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer demo-token" },
      body: JSON.stringify({
        threadId: "demo-thread",
        runId: "demo-run",
        messages: [{ id: "m-1", role: "user", content: "Publish the draft" }],
        state: {},
        tools: [],
        context: [],
        forwardedProps: {},
      }),
    }),
  );
  const events = (await run.text())
    .split("\n\n")
    .filter(Boolean)
    .map((frame) => JSON.parse(frame.replace(/^data:\s*/, "")));
  await close();
  return {
    pageStatus: page.status,
    inlineAllowed: (page.headers.get("content-security-policy") ?? "").includes("unsafe-inline"),
    moduleUnder30KiB: module.length < 30 * 1024,
    interruptType: events.at(-1)?.outcome?.type,
    approvalShows: events.at(-1)?.outcome?.interrupts?.[0]?.metadata?.arguments,
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  if (process.argv.includes("--serve")) {
    const { site } = await createChatSite();
    const server = Bun.serve({ hostname: "127.0.0.1", port: 8787, fetch: site });
    console.log(`Chat on ${server.url}`);
  } else console.log(JSON.stringify(await demo()));
}
