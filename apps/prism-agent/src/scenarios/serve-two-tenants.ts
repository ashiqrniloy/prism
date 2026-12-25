import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mockProvider, providerDone, providerTextDelta } from "@arnilo/prism/testing";
import type { HostConfig } from "../host/config.js";
import { serveRoute, startServeHost } from "../host/serve.js";

const ALICE_KEY = "env:PRISM_AGENT_SERVE_ALICE_KEY";
const BOB_KEY = "env:PRISM_AGENT_SERVE_BOB_KEY";
const ALICE_TOKEN = "alice-serve-test-token";
const BOB_TOKEN = "bob-serve-test-token";
const MODEL = { provider: "mock", model: "m", limits: { contextWindow: 64_000, maxOutputTokens: 0 } };

export interface ServeTwoTenantsResult {
  readonly port: number;
  readonly threads: { readonly alice: string; readonly bob: string };
  readonly statuses: {
    readonly alice: number;
    readonly bob: number;
    readonly bobReadsAlice: number;
    readonly aliceReadsBob: number;
  };
  readonly replies: { readonly alice: string; readonly bob: string };
  readonly crossErrors: {
    readonly bobReadsAlice: string | undefined;
    readonly aliceReadsBob: string | undefined;
  };
}

async function runTurn(
  base: string,
  token: string,
  threadId: string,
  runId: string,
): Promise<{ readonly response: Response; readonly events: { readonly type?: string; readonly delta?: string }[]; readonly text: string }> {
  const response = await fetch(`${base}${serveRoute("coding")}`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({
      threadId,
      runId,
      state: {},
      messages: [{ id: `${runId}-message`, role: "user", content: "hello" }],
      tools: [],
      context: [],
      forwardedProps: {},
    }),
  });
  if (response.headers.get("content-type")?.includes("text/event-stream") !== true) {
    return { response, events: [], text: "" };
  }
  const events = (await response.text())
    .split("\n")
    .filter((line) => line.startsWith("data: "))
    .map((line) => JSON.parse(line.slice(6)) as { readonly type?: string; readonly delta?: string });
  const text = events
    .filter((event) => event.type === "TEXT_MESSAGE_CONTENT" && typeof event.delta === "string")
    .map((event) => event.delta)
    .join("");
  return { response, events, text };
}

/**
 * Two keys mapped to two tenants against one AG-UI server on the mock provider. Each tenant's thread
 * is invisible to the other: a foreign thread id answers 404 with the AG-UI not-found error.
 */
export async function serveTwoTenants(root?: string): Promise<ServeTwoTenantsResult> {
  const ownedRoot = root === undefined;
  const baseRoot = root ?? mkdtempSync(join(tmpdir(), "prism-agent-serve-two-"));
  const workspace = join(baseRoot, "workspace");
  mkdirSync(workspace, { recursive: true });
  const config: HostConfig = {
    models: { orchestrator: MODEL, coding: MODEL, research: MODEL },
    storePath: join(baseRoot, "sessions.db"),
    workspace,
    approval: "ask",
    web: { backend: "obscura" },
    serve: {
      hostname: "127.0.0.1",
      port: 0,
      keys: [
        { key: ALICE_KEY, tenantId: "acme", userId: "alice" },
        { key: BOB_KEY, tenantId: "globex", userId: "bob" },
      ],
    },
  };
  const host = await startServeHost(config, {
    env: { PRISM_AGENT_SERVE_ALICE_KEY: ALICE_TOKEN, PRISM_AGENT_SERVE_BOB_KEY: BOB_TOKEN },
    packages: (agent) => [mockProvider([[providerTextDelta(`hello from ${agent}`), providerDone()]])],
  });
  try {
    const base = `http://127.0.0.1:${host.port}`;
    const aliceThread = "serve-thread-alice";
    const bobThread = "serve-thread-bob";
    const alice = await runTurn(base, ALICE_TOKEN, aliceThread, "alice-run-1");
    const bob = await runTurn(base, BOB_TOKEN, bobThread, "bob-run-1");
    const bobOnAlice = await runTurn(base, BOB_TOKEN, aliceThread, "bob-run-foreign");
    const aliceOnBob = await runTurn(base, ALICE_TOKEN, bobThread, "alice-run-foreign");

    const readError = async (response: Response): Promise<string | undefined> => {
      const body = (await response.json()) as { readonly error?: { readonly code?: string } } | undefined;
      return body?.error?.code;
    };
    const bobReadsAlice = await readError(bobOnAlice.response);
    const aliceReadsBob = await readError(aliceOnBob.response);
    return {
      port: host.port,
      threads: { alice: aliceThread, bob: bobThread },
      statuses: {
        alice: alice.response.status,
        bob: bob.response.status,
        bobReadsAlice: bobOnAlice.response.status,
        aliceReadsBob: aliceOnBob.response.status,
      },
      replies: { alice: alice.text, bob: bob.text },
      crossErrors: { bobReadsAlice, aliceReadsBob },
    };
  } finally {
    await host.close();
    if (ownedRoot) rmSync(baseRoot, { recursive: true, force: true });
  }
}
