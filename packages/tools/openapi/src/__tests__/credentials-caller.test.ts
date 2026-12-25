import { it, spyOn } from "bun:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { createAgent, type CredentialContext } from "@arnilo/prism";
import { mockProvider, providerDone, providerToolCall, toolCallContent } from "@arnilo/prism/testing";
import toolsOpenapi from "../index.js";

it("resolves OpenAPI header credentials with the live tool caller", async () => {
  const source = fileURLToPath(new URL("./fixtures/petstore.json", import.meta.url));
  const principal = { kind: "user", id: "alice" };
  const calls: Array<{ ref: string; context: CredentialContext }> = [];
  const headers: Array<string | null> = [];
  const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (_input: RequestInfo | URL, init?: RequestInit) => {
    headers.push(new Headers(init?.headers).get("authorization"));
    return Response.json([{ id: 42, name: "fixture-pet" }]);
  }) as unknown as typeof fetch);
  let agent: Awaited<ReturnType<typeof createAgent>> | undefined;
  try {
    agent = await createAgent({
      model: "mock/demo",
      slots: {
        credentials: {
          resolve(ref, context) {
            calls.push({ ref, context });
            return context.principal?.id === principal.id ? { type: "api_key", value: "fixture-auth" } : undefined;
          },
        },
      },
      packages: [
        mockProvider(
          ["allowed", "missing"].flatMap((id) => [
            [providerToolCall(toolCallContent(id, "pet_listPets", {})), providerDone()],
            [providerDone()],
          ]),
        ),
        toolsOpenapi({
          specs: [{ id: "pet", source, baseUrl: "https://api.example.test", headers: { Authorization: "keyring:pets" } }],
        }),
      ],
    });
    assert.equal(calls.length, 0);
    const session = await agent.session({ id: "openapi-caller", create: true });
    assert.equal((await session.run("list pets", { principal })).status, "completed");
    assert.deepEqual(headers, ["fixture-auth"]);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.ref, "keyring:pets");
    assert.equal(calls[0]?.context.package, "@arnilo/prism-tools/openapi");
    assert.equal(calls[0]?.context.sessionId, session.id);
    assert.deepEqual(calls[0]?.context.principal, principal);
    assert.ok(calls[0]?.context.signal instanceof AbortSignal);
    assert.match(JSON.stringify(await session.entries()), /fixture-pet/);

    assert.equal((await session.run("list pets", { principal: { kind: "user", id: "bob" } })).status, "completed");
    assert.equal(calls.length, 2);
    assert.deepEqual(headers, ["fixture-auth"]);
    assert.match(JSON.stringify(await session.entries()), /unresolved credential ref for header Authorization/);
  } finally {
    fetchSpy.mockRestore();
    await agent?.dispose();
  }
});
