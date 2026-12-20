import assert from "node:assert/strict";
import { it } from "bun:test";
import { createAgent, type CredentialContext } from "@arnilo/prism";
import { typesafe, typeSafeModels } from "../../../typesafe/src/index.js";
import { laya, layaModels } from "../index.js";

const principal = { kind: "user", id: "decision-user" } as const;
const schema = {
  type: "object",
  properties: { verdict: { type: "string", enum: ["allow", "deny"], description: "Select a verdict" } },
  required: ["verdict"],
};

for (const { id, model, pkg, required } of [
  { id: "laya", model: layaModels[0]!, pkg: laya, required: false },
  { id: "typesafe", model: typeSafeModels[0]!, pkg: typesafe, required: true },
]) {
  it(`systemone_passes_the_request_to_the_slot (${id})`, async () => {
    const seen: CredentialContext[] = [];
    const authorization: (string | null)[] = [];
    const agent = await createAgent({
      model,
      principal,
      slots: {
        credentials: {
          resolve(_ref, context) {
            seen.push(context);
            return context.principal ? { type: "api_key", value: "fixture-scoped-key" } : undefined;
          },
        },
      },
      packages: [
        pkg({
          fetch: (async (_url, init) => {
            authorization.push(new Headers(init?.headers).get("authorization"));
            return Response.json({ model: model.model, answers: { verdict: { type: "choice", choice: "allow" } } });
          }) as typeof fetch,
        }),
      ],
    });
    try {
      const owner = `@arnilo/prism-ai/${id}`;
      assert.equal(seen.length, required ? 1 : 0);
      if (required) assert.deepEqual(seen[0], { package: owner });
      assert.equal(
        agent.inspect().statusNotes.some((note) => note.message.includes("no API key")),
        required,
      );
      const session = await agent.session();
      seen.length = 0;
      const result = await session.run("decide", {
        providerOptions: { structuredOutput: { name: "decision", schema } },
      });
      assert.equal(result.status, "completed", result.error?.message);
      const signal = seen[0]?.signal;
      assert.ok(signal instanceof AbortSignal);
      assert.deepEqual(seen, [{ package: owner, sessionId: session.id, principal, signal }]);
      assert.deepEqual(authorization, ["Bearer fixture-scoped-key"]);
    } finally {
      await agent.dispose();
    }
  });
}
