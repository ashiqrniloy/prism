/**
 * Obscura composition example (plan 039): one host-installed binary, three generic
 * surfaces — agent tools, managed CDP + Playwright, and the full MCP surface.
 * Install first: `bun add @arnilo/prism-tools @arnilo/prism-hosts/mcp-server` and install the Obscura CLI
 * (https://github.com/h4ckf0r0day/obscura). Every factory fails closed until the
 * binary exists; hosts need no Obscura-specific branch because everything here is
 * a plain `ToolDefinition[]`.
 */
import { createAgent, providerDone, providerTextDelta } from "@arnilo/prism";
import { mockProvider } from "@arnilo/prism/testing";
import { createBrowserTools } from "@arnilo/prism-tools/browser";
import {
  connectObscuraCdp,
  createObscuraMcpTools,
  createObscuraWebTools,
  DEFAULT_OBSCURA_PROCESS_LIMITS,
  validateObscuraCommand,
} from "@arnilo/prism-tools/web";

const OBSCURA = "/usr/local/bin/obscura";

export async function demo() {
  validateObscuraCommand({ command: OBSCURA }, DEFAULT_OBSCURA_PROCESS_LIMITS);

  // 1. Bounded CLI web tools: web_search/web_fetch + obscura_fetch/obscura_scrape.
  const web = createObscuraWebTools({ command: OBSCURA });

  // 2. Managed CDP server + Playwright browser composed into generic browser tools. A hand-built
  // manager is fail-closed like the package: without a contained-proxy attestation it denies every
  // navigation. This local example opts out (the manager form of `toolsBrowser({ directEgress: true })`)
  // and narrows browsing to one origin; production passes `containedProxyAttestation` instead.
  // Over Obscura the WebSocket policy route sees page sockets and a denied one never reaches its
  // server, but Obscura opens no real WebSocket connection, so pages that need one do not work.
  const cdp = await connectObscuraCdp({ command: OBSCURA, args: ["serve", "--port", "9222"] });
  const browser = createBrowserTools({
    browser: cdp.browser,
    networkPolicy: { requireContainedProxy: false, validateUrl: (url) => url.origin === "https://example.com" },
  });

  // 3. Full Obscura MCP surface (navigation, snapshots, interaction, capture).
  const mcp = await createObscuraMcpTools({ transport: { type: "stdio", command: OBSCURA, args: ["mcp"] } });

  // The same ToolDefinition[] works in every Prism host (sessions, MCP server,
  // server handler, AG-UI/ACP, workflows, and supervisors).
  const agent = await createAgent({
    model: { provider: "openai", model: "gpt-5.2" },
    packages: [mockProvider([[providerTextDelta("demo"), providerDone()]], { id: "openai" })], // replace with a real provider
    tools: { add: [...web.tools, ...browser, ...mcp.tools] },
  });
  void agent;

  await mcp.close();
  await cdp.close(); // closes the browser, then the owned `obscura serve` child
}

void demo;
