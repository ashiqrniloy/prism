import assert from "node:assert/strict";
import { it } from "bun:test";
import { createAgent, type CredentialContext, type Secret } from "@arnilo/prism";
import { KILO_DEFAULT_API_KEY_REF, KILO_DEFAULT_CREDENTIAL_REF, KILO_ORGANIZATION_HEADER, kilo } from "../index.js";

const principal = { kind: "user", id: "kilo-user" } as const;
const chat = `data: {"choices":[{"delta":{"content":"hello"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n`;

function login(id: string): Secret {
  return { type: "bearer", value: `fixture-${id}`, metadata: { organizationId: id } };
}

async function fixture(organizationId?: string, discover = false) {
  const reads: { ref: string; context: CredentialContext }[] = [];
  const requests: { url: string; headers: Headers }[] = [];
  let credential = login("initial");
  let apiKey: Secret | undefined;
  const agent = await createAgent({
    model: { provider: "kilo", model: "fixture" },
    principal,
    slots: {
      credentials: {
        resolve(ref, context) {
          reads.push({ ref, context });
          return ref === KILO_DEFAULT_API_KEY_REF ? apiKey : credential;
        },
      },
    },
    packages: [
      kilo({
        ...(organizationId === undefined ? {} : { organizationId }),
        ...(discover ? {} : { models: [] }),
        dataCollection: "deny",
        fetch: (async (url, init) => {
          requests.push({ url: String(url), headers: new Headers(init?.headers) });
          if (init?.method === "GET") return Response.json({ data: [] });
          return new Response(chat, { headers: { "content-type": "text/event-stream" } });
        }) as typeof fetch,
      }),
    ],
  });
  return {
    agent,
    reads,
    requests,
    setLogin: (secret: Secret) => {
      credential = secret;
    },
    setApiKey: (secret: Secret) => {
      apiKey = secret;
    },
  };
}

it("kilo_passes_the_request_to_the_slot", async () => {
  const { agent, reads, requests } = await fixture();
  try {
    assert.deepEqual(
      reads.map(({ context }) => context),
      [{ package: "@arnilo/prism-ai/kilo" }, { package: "@arnilo/prism-ai/kilo" }],
    );
    const session = await agent.session();
    reads.length = 0;
    assert.equal((await session.run("hello")).status, "completed");
    assert.deepEqual(
      reads.map(({ ref }) => ref),
      [KILO_DEFAULT_API_KEY_REF, KILO_DEFAULT_CREDENTIAL_REF],
    );
    for (const { context } of reads) {
      assert.equal(context.package, "@arnilo/prism-ai/kilo");
      assert.equal(context.sessionId, session.id);
      assert.deepEqual(context.principal, principal);
      assert.ok(context.signal instanceof AbortSignal);
    }
    assert.equal(requests.at(-1)?.headers.get(KILO_ORGANIZATION_HEADER), "initial");
  } finally {
    await agent.dispose();
  }
});

it("kilo_organization_follows_a_new_login", async () => {
  const { agent, requests, setLogin } = await fixture();
  try {
    const session = await agent.session();
    assert.equal((await session.run("first")).status, "completed");
    setLogin(login("rotated"));
    assert.equal((await session.run("second")).status, "completed");
    setLogin({ type: "bearer", value: "fixture-personal" });
    assert.equal((await session.run("third")).status, "completed");
    assert.deepEqual(
      requests.map(({ headers }) => [headers.get("authorization"), headers.get(KILO_ORGANIZATION_HEADER)]),
      [
        ["Bearer fixture-initial", "initial"],
        ["Bearer fixture-rotated", "rotated"],
        ["Bearer fixture-personal", null],
      ],
    );
  } finally {
    await agent.dispose();
  }
});

it("kilo_uses_configured_organization_and_api_key_over_login", async () => {
  const { agent, reads, requests, setApiKey } = await fixture("configured");
  try {
    setApiKey({ type: "api_key", value: "fixture-key" });
    const session = await agent.session();
    reads.length = 0;
    assert.equal((await session.run("hello")).status, "completed");
    assert.deepEqual(
      reads.map(({ ref }) => ref),
      [KILO_DEFAULT_API_KEY_REF],
    );
    assert.equal(requests.at(-1)?.headers.get("authorization"), "Bearer fixture-key");
    assert.equal(requests.at(-1)?.headers.get(KILO_ORGANIZATION_HEADER), "configured");
  } finally {
    await agent.dispose();
  }
});

it("kilo_catalog_resolves_organization_without_a_model_caller", async () => {
  const { agent, reads, requests, setLogin } = await fixture(undefined, true);
  try {
    setLogin(login("catalog"));
    reads.length = 0;
    await agent.models.list();
    assert.deepEqual(
      reads.map(({ ref }) => ref),
      [KILO_DEFAULT_API_KEY_REF, KILO_DEFAULT_CREDENTIAL_REF],
    );
    for (const { context } of reads) assert.deepEqual(context, { package: "@arnilo/prism-ai/kilo" });
    assert.ok(requests[0]?.url.endsWith("/organizations/catalog/models"));
    assert.equal(requests[0]?.headers.get(KILO_ORGANIZATION_HEADER), "catalog");
    assert.equal(requests[0]?.headers.get("authorization"), "Bearer fixture-catalog");
  } finally {
    await agent.dispose();
  }
});
